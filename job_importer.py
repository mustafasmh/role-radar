"""Import public job pages without browser sessions, AI, or protection bypasses."""

import html
import http.client
import ipaddress
import json
import re
import socket
import time
from urllib.parse import urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup, Comment, NavigableString, Tag

MAX_BYTES = 3_000_000
MAX_TEXT = 40_000
REQUEST_BUDGET = 25
ALLOWED = {"p", "br", "strong", "b", "em", "i", "u", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "a"}
REMOVE = "script,style,iframe,object,svg,noscript,nav,header,footer,form,button,input,select,textarea,[hidden],[aria-hidden='true']"
DESCRIPTION_SELECTORS = (
    "[itemprop='description']", "#jobDescriptionText", "#job-description",
    "#job_description", ".job-description", ".job_description", ".jobDescription",
    ".description__text", ".show-more-less-html__markup", ".jobs-description__content",
    "[data-testid='jobDescriptionText']", "[data-testid='job-description']",
    "[data-automation-id='jobPostingDescription']", "[data-test='job-description']",
    ".posting-page .content", "#content .job__description", ".job-detail-description",
    ".job-details-description", ".job-description-content", ".job_description_content",
    ".job-detail .description", ".job-detail .text", ".jobDescriptionContent",
)
JOB_HEADING = re.compile(r"^(?:about (?:the |this )?(?:job|role|position)|job description|responsibilities|what you(?:'|’)ll (?:do|bring)|requirements|qualifications)\s*:?$", re.I)
NOISE_HEADING = re.compile(r"^(?:similar jobs|related jobs|recommended jobs|people also viewed|other jobs|apply (?:now|for this job)|share this job)\s*:?$", re.I)


class JobImportError(ValueError):
    pass


def public_target(url):
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError()
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if port not in (80, 443):
            raise ValueError()
        host = parsed.hostname.encode("idna").decode("ascii")
    except (ValueError, UnicodeError):
        raise JobImportError("Enter a public HTTP or HTTPS job link without credentials or a custom port.") from None
    try:
        addresses = list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)))
    except OSError:
        raise JobImportError("The website could not be found. Check the link and your internet connection.") from None
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise JobImportError("Only public job websites can be imported; local or private addresses are not supported.")
    return parsed, host, port, addresses


def fetch_page(url):
    """Validate every redirect and connect to the validated IP, retaining TLS host verification."""
    deadline = time.monotonic() + REQUEST_BUDGET
    redirects = retries = 0
    while True:
        parsed, host, port, addresses = public_target(url)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise JobImportError("The website took too long to respond. Please try again later.")
        connection_class = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        connection = connection_class(host, port=port, timeout=min(8, remaining))
        # Pin the resolved public address so a second DNS lookup cannot reach a private host.
        connection._create_connection = lambda address, timeout, source_address=None: socket.create_connection((addresses[0], port), timeout, source_address)
        try:
            path = urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
            connection.request("GET", path, headers={"User-Agent": "RoleRadarJobImporter/2.0", "Accept": "text/html,application/xhtml+xml", "Accept-Encoding": "identity"})
            response = connection.getresponse()
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader("Location")
                if not location or redirects >= 5:
                    raise JobImportError("The job link redirects too many times or has an invalid redirect.")
                url = urljoin(url, location)
                redirects += 1
                continue
            if response.status in (401, 403, 429, 999):
                raise JobImportError("This website requires login, blocks automatic access, or is rate limiting requests. Paste the description manually or try the employer’s direct posting.")
            if response.status == 404 or response.status == 410:
                raise JobImportError("This job page was removed or could not be found.")
            if response.status in (502, 503, 504) and retries < 1:
                retries += 1
                continue
            if response.status != 200:
                raise JobImportError(f"The job website returned HTTP {response.status}. Please try again later.")
            if response.getheader("Content-Encoding", "identity").lower() != "identity":
                raise JobImportError("The website returned an unsupported compressed response.")
            content_type = response.getheader("Content-Type", "").lower()
            if not any(kind in content_type for kind in ("text/html", "application/xhtml+xml")):
                raise JobImportError("Use an individual job webpage rather than a PDF, download, or API link.")
            chunks = []
            size = 0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise JobImportError("The website took too long to respond. Please try again later.")
                if connection.sock:
                    connection.sock.settimeout(min(8, remaining))
                chunk = response.read1(min(65536, MAX_BYTES + 1 - size))
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_BYTES:
                    raise JobImportError("This page is too large to import. Try the employer’s direct job posting.")
                chunks.append(chunk)
            charset = re.search(r"charset=['\"]?([\w-]+)", content_type)
            encoding = charset.group(1) if charset else "utf-8"
            try:
                page = b"".join(chunks).decode(encoding, errors="replace")
            except LookupError:
                page = b"".join(chunks).decode("utf-8", errors="replace")
            return page, url
        except (OSError, http.client.HTTPException):
            if retries < 1 and time.monotonic() < deadline:
                retries += 1
                continue
            raise JobImportError("The website timed out or the connection failed. Try again later or paste the description manually.") from None
        finally:
            connection.close()


def structured_jobs(value, depth=0):
    if depth > 25:
        return
    if isinstance(value, list):
        for item in value:
            yield from structured_jobs(item, depth + 1)
    elif isinstance(value, dict):
        kinds = value.get("@type", [])
        kinds = [kinds] if isinstance(kinds, str) else kinds
        if isinstance(kinds, list) and any(str(kind).rstrip("/").split("/")[-1] == "JobPosting" for kind in kinds):
            yield value
            return
        for item in value.values():
            if isinstance(item, (dict, list)):
                yield from structured_jobs(item, depth + 1)


def plain(value):
    if not isinstance(value, str):
        return ""
    return BeautifulSoup(value, "html.parser").get_text(" ", strip=True)


def rich_content(node):
    """Return a balanced allowlisted HTML fragment with a visible-text budget."""
    fragment = BeautifulSoup(str(node), "html.parser")
    for element in fragment.select(REMOVE):
        element.decompose()
    for heading in list(fragment.find_all(re.compile(r"^h[1-6]$"))):
        if NOISE_HEADING.match(heading.get_text(" ", strip=True)):
            # Trim only within this section, never include related-job cards.
            for sibling in list(heading.next_siblings):
                sibling.extract()
            heading.decompose()
    budget = [MAX_TEXT]

    def render(element):
        if budget[0] <= 0:
            return ""
        if isinstance(element, Comment):
            return ""
        if isinstance(element, NavigableString):
            text = str(element)[:budget[0]]
            budget[0] -= len(text)
            return html.escape(text, quote=False)
        if not isinstance(element, Tag):
            return ""
        contents = "".join(render(child) for child in element.children)
        tag = element.name
        if tag in ("div", "section", "article", "dl", "dt", "dd"):
            return contents + "<br>"
        if tag not in ALLOWED:
            return contents
        if tag == "br":
            return "<br>"
        attrs = ""
        if tag == "a":
            href = element.get("href", "")
            if isinstance(href, str) and re.match(r"^https?://", href, re.I):
                attrs = f' href="{html.escape(href, quote=True)}" rel="noopener noreferrer"'
        return f"<{tag}{attrs}>{contents}</{tag}>"

    return "".join(render(child) for child in fragment.children).strip()


def extract_job(page, url):
    soup = BeautifulSoup(page, "html.parser")
    page_title = soup.title.get_text(" ", strip=True) if soup.title else ""
    if re.search(r"^(?:just a moment|access denied|security (?:check|verification)|verify (?:you are|your identity)|sign in|log in|page not found|job not found)", page_title, re.I) or soup.select_one("#challenge-form, #captcha, .g-recaptcha"):
        raise JobImportError("The website returned a login or security-check page instead of the job. Paste the description manually.")

    def meta(*names):
        for name in names:
            tag = soup.find("meta", attrs={"property": name}) or soup.find("meta", attrs={"name": name})
            if tag and tag.get("content"):
                return plain(tag["content"])
        return ""

    jobs = []
    for script in soup.find_all("script", type=re.compile(r"application/(?:ld\+json|json)", re.I)):
        try:
            jobs.extend(structured_jobs(json.loads(script.string or script.get_text())))
        except (ValueError, RecursionError):
            continue
    path = urlsplit(url).path.rstrip("/")
    matching = [job for job in jobs if isinstance(job.get("url"), str) and urlsplit(job["url"]).path.rstrip("/") == path]
    if len(jobs) > 1 and not matching:
        raise JobImportError("This page lists several jobs. Open one job and import its individual posting link.")
    job = (matching or jobs or [{}])[0]
    company = job.get("hiringOrganization", {})
    company = company.get("name", "") if isinstance(company, dict) else company
    company = plain(company)
    title = plain(job.get("title", ""))
    if not title:
        headings = soup.select("[itemprop='title'], main h1, article h1, .job-title, h2[data-qa='posting-name']")
        if not headings:
            headings = soup.select("h1")
        title = next((heading.get_text(" ", strip=True) for heading in headings if heading.get_text(" ", strip=True)), "")
        title = title or meta("og:title", "twitter:title") or page_title
    if urlsplit(url).hostname in ("www.python.org", "python.org"):
        # Python.org's site-wide hero precedes the actual listing header.
        job_title = page_title.rsplit(" | Python.org", 1)[0]
        if ", " in job_title:
            title, python_company = job_title.rsplit(", ", 1)
            company = company or python_company
    if not company:
        node = soup.select_one("[itemprop='hiringOrganization'] [itemprop='name'], [itemprop='hiringOrganization'], [data-testid='inlineHeader-companyName'], .topcard__org-name-link, .job-company-name")
        if node:
            company = node.get("content") or node.get_text(" ", strip=True)
            if not company:
                name = node.select_one("[itemprop='name']")
                company = name.get("content", "") if name else ""
    if not company:
        match = re.match(r"^(.+?)\s+(?:hiring|at)\s+(.+?)(?:\s+in\s+.+)?(?:\s*\|.*)?$", title, re.I)
        if match:
            if " hiring " in title.lower():
                company, title = match.group(1), match.group(2)
            else:
                title, company = match.group(1), match.group(2)
    title = re.sub(r"\s*[|–—]\s*(?:LinkedIn|Indeed|Wellfound|SmartRecruiters|Lever|Careers).*$", "", title, flags=re.I).strip()
    candidates = []
    description = job.get("description", "")
    if isinstance(description, str) and description.strip():
        # Some publishers HTML-escape the entire fragment inside JSON.
        if "&lt;" in description and not re.search(r"<[a-z]", description, re.I):
            description = html.unescape(description)
        if not re.search(r"<[a-z]", description, re.I):
            description = "".join(f"<p>{html.escape(line)}</p>" for line in description.splitlines() if line.strip())
        candidates.append((len(plain(description)), description, "structured"))
    for element in soup.select(REMOVE):
        element.decompose()
    for selector in DESCRIPTION_SELECTORS:
        for element in soup.select(selector):
            text_length = len(element.get_text(" ", strip=True))
            if text_length >= 80:
                candidates.append((text_length, str(element), "description"))
    # Semantic fallback for sites with custom class names: collect a description
    # heading and its siblings, stopping at unrelated job/application sections.
    if not candidates:
        for heading in soup.find_all(re.compile(r"^h[1-6]$")):
            if not JOB_HEADING.match(heading.get_text(" ", strip=True)):
                continue
            parts = [str(heading)]
            for sibling in heading.next_siblings:
                if isinstance(sibling, Tag) and NOISE_HEADING.match(sibling.get_text(" ", strip=True)):
                    break
                parts.append(str(sibling))
            fragment = "".join(parts)
            if len(plain(fragment)) >= 80:
                candidates.append((len(plain(fragment)), fragment, "description"))
                break
    warnings = []
    if candidates:
        # Prefer structured data unless the real description is much longer.
        structured = [item for item in candidates if item[2] == "structured"]
        best = max(candidates, key=lambda item: item[0])
        chosen = structured[0] if structured and structured[0][0] >= best[0] * .75 else best
        markup = rich_content(chosen[1])
        source = chosen[2]
        if chosen[0] > MAX_TEXT:
            warnings.append("The description was shortened to fit the import limit.")
    else:
        summary = meta("description", "og:description", "twitter:description")
        if not summary or len(summary) < 40:
            raise JobImportError("No readable job description was found. This page may need JavaScript, login, or an individual job link. Paste the description manually.")
        markup = f"<p>{html.escape(summary)}</p>"
        source = "summary"
        warnings.append("Only the page’s short summary was available. Paste the full description before generating a tailored draft.")
    if not plain(markup):
        raise JobImportError("The page did not contain a readable job description.")
    if not company:
        warnings.append("The company could not be identified; please enter it.")
    if not title:
        warnings.append("The role could not be identified; please enter it.")
    return {"company": company[:300], "role": title[:300], "job_description": markup, "job_url": url, "warnings": warnings, "source": source}


def import_job_from_url(url):
    page, final_url = fetch_page(url)
    return extract_job(page, final_url)
