export async function api(path, method = "GET", body, format = "json") {
  const args = { method };
  if (body !== undefined) {
    args.headers = { "Content-Type": "application/json" };
    args.body = JSON.stringify(body);
  }
  const response = await fetch(path, args);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return format === "blob" ? response.blob() : response.json();
}
