import json
import unittest
from unittest.mock import patch

from job_importer import JobImportError, MAX_TEXT, extract_job, fetch_page, plain, public_target, rich_content

URL = 'https://careers.example.com/jobs/123'
DETAIL = '<h2>Responsibilities</h2><p>Build useful software with our engineering team and collaborate with designers.</p><ul><li>Write <strong>Python</strong> services and maintain reliable integrations.</li><li>Review code and help teammates develop their skills.</li></ul>'


def structured(description=DETAIL, **extra):
    job = {'@type': 'JobPosting', 'title': 'Software Engineer', 'hiringOrganization': {'name': 'Acme'}, 'description': description, 'url': URL}
    job.update(extra)
    return '<script type="application/ld+json">' + json.dumps({'wrapper': {'@graph': [job]}}) + '</script>'


class ExtractionTests(unittest.TestCase):
    def test_nested_schema_retains_format_and_words(self):
        result = extract_job(structured(), URL)
        self.assertEqual(result['company'], 'Acme')
        self.assertEqual(result['role'], 'Software Engineer')
        self.assertIn('<h2>Responsibilities</h2>', result['job_description'])
        self.assertIn('<strong>Python</strong>', result['job_description'])
        self.assertIn('<li>', result['job_description'])

    def test_schema_uri_type_and_escaped_html(self):
        result = extract_job(structured('&lt;h2&gt;Responsibilities&lt;/h2&gt;&lt;p&gt;Build Python services&lt;/p&gt;', **{'@type': ['https://schema.org/JobPosting']}), URL)
        self.assertIn('<h2>Responsibilities</h2>', result['job_description'])

    def test_plain_structured_paragraphs(self):
        result = extract_job(structured('First paragraph.\nSecond paragraph.'), URL)
        self.assertEqual(result['job_description'], '<p>First paragraph.</p><p>Second paragraph.</p>')

    def test_dom_beats_short_metadata(self):
        result = extract_job('<title>Role at Acme | LinkedIn</title><meta name="description" content="Short summary"><div class="show-more-less-html__markup">' + DETAIL + '</div>', URL)
        self.assertIn('<strong>Python</strong>', result['job_description'])
        self.assertNotIn('Short summary', result['job_description'])

    def test_workday_container(self):
        result = extract_job('<h1>Engineer</h1><div data-automation-id="jobPostingDescription">' + DETAIL + '</div>', URL)
        self.assertEqual(result['source'], 'description')

    def test_smartrecruiters_microdata_and_empty_heading(self):
        page = '<h1></h1><h1 itemprop="title">Engineer</h1><div itemprop="hiringOrganization"><meta itemprop="name" content="Acme"></div><div itemprop="description">' + DETAIL + '</div>'
        result = extract_job(page, URL)
        self.assertEqual((result['company'], result['role']), ('Acme', 'Engineer'))

    def test_semantic_fallback_removes_related_jobs(self):
        result = extract_job('<main><h1>Engineer</h1>' + DETAIL + '<h2>Related jobs</h2><p>Unrelated company</p></main>', URL)
        self.assertNotIn('Unrelated company', result['job_description'])
        self.assertIn('Python', result['job_description'])

    def test_metadata_summary_warns(self):
        result = extract_job('<title>Engineer at Acme</title><meta name="description" content="Apply for this engineering role at Acme. Help us build reliable services.">', URL)
        self.assertEqual(result['source'], 'summary')
        self.assertTrue(result['warnings'])

    def test_javascript_shell_is_not_success(self):
        with self.assertRaisesRegex(JobImportError, 'JavaScript'):
            extract_job('<title>Careers</title><div id="app"></div>', URL)

    def test_challenge_is_not_a_job(self):
        with self.assertRaisesRegex(JobImportError, 'security-check'):
            extract_job('<title>Just a moment...</title><form id="challenge-form"></form>', URL)

    def test_multiple_jobs_need_individual_url(self):
        page = structured(url='/other') + structured(url='/another')
        with self.assertRaisesRegex(JobImportError, 'several jobs'):
            extract_job(page, URL)

    def test_matching_job_selected_from_multiple(self):
        page = structured(url='/other', title='Other role') + structured()
        self.assertEqual(extract_job(page, URL)['role'], 'Software Engineer')

    def test_scripts_events_and_unsafe_links_removed(self):
        output = rich_content('<h3 onclick="alert(1)">Title</h3><p>A</p><script>secret()</script><a href="javascript:alert(1)">link</a><!-- comment -->')
        for forbidden in ('onclick', 'javascript:', 'secret()', 'comment'):
            self.assertNotIn(forbidden, output)
        self.assertIn('<h3>Title</h3>', output)

    def test_limit_keeps_html_balanced(self):
        output = rich_content('<p><strong>' + 'x' * (MAX_TEXT + 50) + '</strong></p>')
        self.assertEqual(len(plain(output)), MAX_TEXT)
        self.assertTrue(output.endswith('</strong></p>'))


class Response:
    def __init__(self, status=200, body=b'', headers=None):
        self.status, self.body = status, body
        self.headers = headers or {'Content-Type': 'text/html; charset=utf-8'}

    def getheader(self, name, default=None):
        return self.headers.get(name, default)

    def read1(self, count):
        result, self.body = self.body[:count], self.body[count:]
        return result


class FetchTests(unittest.TestCase):
    def setUp(self):
        self.dns = patch('job_importer.socket.getaddrinfo', return_value=[(2, 1, 6, '', ('8.8.8.8', 443))])
        self.dns.start()
        self.addCleanup(self.dns.stop)
        self.connection = patch('job_importer.http.client.HTTPSConnection')
        self.client = self.connection.start().return_value
        self.addCleanup(self.connection.stop)

    def test_private_addresses_rejected(self):
        with patch('job_importer.socket.getaddrinfo', return_value=[(2, 1, 6, '', ('127.0.0.1', 443))]):
            with self.assertRaisesRegex(JobImportError, 'private'):
                public_target(URL)

    def test_credentials_and_schemes_rejected(self):
        for url in ('file:///etc/passwd', 'https://user:pass@example.com/', 'https://example.com:8888/'):
            with self.subTest(url=url), self.assertRaises(JobImportError):
                public_target(url)

    def test_forbidden_not_retried(self):
        self.client.getresponse.return_value = Response(403)
        with self.assertRaisesRegex(JobImportError, 'blocks automatic'):
            fetch_page(URL)
        self.assertEqual(self.client.request.call_count, 1)

    def test_temporary_service_error_retried_once(self):
        self.client.getresponse.side_effect = [Response(503), Response(body=b'<h1>Engineer</h1>')]
        self.assertIn('Engineer', fetch_page(URL)[0])
        self.assertEqual(self.client.request.call_count, 2)

    def test_pdf_rejected(self):
        self.client.getresponse.return_value = Response(headers={'Content-Type': 'application/pdf'})
        with self.assertRaisesRegex(JobImportError, 'PDF'):
            fetch_page(URL)

    def test_rate_limit_not_retried(self):
        self.client.getresponse.return_value = Response(429)
        with self.assertRaisesRegex(JobImportError, 'rate limiting'):
            fetch_page(URL)
        self.assertEqual(self.client.request.call_count, 1)

    def test_retry_stops_after_second_service_error(self):
        self.client.getresponse.side_effect = [Response(503), Response(503)]
        with self.assertRaisesRegex(JobImportError, 'HTTP 503'):
            fetch_page(URL)
        self.assertEqual(self.client.request.call_count, 2)

    def test_missing_page(self):
        self.client.getresponse.return_value = Response(404)
        with self.assertRaisesRegex(JobImportError, 'removed'):
            fetch_page(URL)

    def test_oversized_page(self):
        self.client.getresponse.return_value = Response(body=b'x' * 3000001)
        with self.assertRaisesRegex(JobImportError, 'too large'):
            fetch_page(URL)

    def test_redirect_is_revalidated(self):
        self.client.getresponse.return_value = Response(302, headers={'Location': 'http://127.0.0.1/'})
        with patch('job_importer.socket.getaddrinfo', side_effect=[[(2, 1, 6, '', ('8.8.8.8', 443))], [(2, 1, 6, '', ('127.0.0.1', 80))]]):
            with self.assertRaisesRegex(JobImportError, 'private'):
                fetch_page(URL)


if __name__ == '__main__':
    unittest.main()
