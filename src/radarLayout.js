const TARGET_SIZE = 44;
const TARGET_GAP = 6;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function applicationTimestamp(application) {
  const value = application.updated_at || application.created_at;
  return value ? new Date(`${String(value).replace(" ", "T")}Z`).getTime() || 0 : 0;
}

function applicationHash(application) {
  const id = String(application.id || application.role || "");
  return [...id].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 7);
}

export function radarPosition(application, status = application.status) {
  const hash = applicationHash(application);
  const stage = Math.max(0, ["applied", "interviewing", "offer", "rejected", "withdrawn"].indexOf(status));
  const angle = ((stage * 72 - 90 + (hash % 35) - 17) * Math.PI) / 180;
  const radius = 20 + (hash % 64);
  return {
    left: `${50 + Math.cos(angle) * radius * 0.43}%`,
    top: `${50 + Math.sin(angle) * radius * 0.43}%`,
  };
}

function distanceBetween(left, right) {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

function toPixels(position, diameter) {
  return {
    x: Number.parseFloat(position.left) * diameter / 100,
    y: Number.parseFloat(position.top) * diameter / 100,
  };
}

function toPercent(point, diameter) {
  return {
    left: `${point.x / diameter * 100}%`,
    top: `${point.y / diameter * 100}%`,
  };
}

function findOpenPoint(base, occupied, diameter, minimumSpacing, maxRadius, hash) {
  const center = diameter / 2;
  const furthestOffset = maxRadius + distanceBetween(base, { x: center, y: center });
  const phase = (hash % 360) * Math.PI / 180;

  for (let step = 0; ; step += 1) {
    const offset = step === 0 ? 0 : minimumSpacing * 0.55 * Math.sqrt(step);
    if (offset > furthestOffset) return null;

    const angle = phase + step * GOLDEN_ANGLE;
    const point = {
      x: base.x + Math.cos(angle) * offset,
      y: base.y + Math.sin(angle) * offset,
    };
    if (distanceBetween(point, { x: center, y: center }) > maxRadius) continue;
    if (occupied.every((item) => distanceBetween(point, item.point) >= minimumSpacing)) return point;
  }
}

export function layoutRadarApplications(applications, diameter, targetSize = TARGET_SIZE) {
  if (!applications.length) return [];

  const size = Math.max(1, diameter);
  const center = size / 2;
  const maxRadius = Math.max(0, center - targetSize / 2 - TARGET_GAP);
  const minimumSpacing = targetSize + TARGET_GAP;
  const orderedApplications = [...applications].sort((left, right) => (
    applicationTimestamp(left) - applicationTimestamp(right)
    || String(left.id).localeCompare(String(right.id))
  ));
  const occupied = [];

  for (const application of orderedApplications) {
    const hash = applicationHash(application);
    const base = toPixels(radarPosition(application), size);
    const point = findOpenPoint(base, occupied, size, minimumSpacing, maxRadius, hash);

    if (point) {
      occupied.push({ type: "application", application, point });
      continue;
    }

    const nearest = occupied.reduce((closest, item) => (
      !closest || distanceBetween(base, item.point) < distanceBetween(base, closest.point)
        ? item
        : closest
    ), null);

    if (!nearest) {
      occupied.push({ type: "cluster", applications: [application], point: { x: center, y: center } });
    } else if (nearest.type === "cluster") {
      nearest.applications.push(application);
    } else {
      nearest.type = "cluster";
      nearest.applications = [nearest.application, application];
      delete nearest.application;
    }
  }

  return occupied.map((item, index) => ({
    ...item,
    key: item.type === "cluster"
      ? `cluster-${item.applications.map(({ id }) => id).join("-")}`
      : `application-${item.application.id ?? index}`,
    point: toPercent(item.point, size),
  }));
}
