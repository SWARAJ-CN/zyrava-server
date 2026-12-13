import https from "node:https";

// The default connection race can abandon every reachable IPv4 address in
// 250 ms each on a slow dual-stack network. Give the CDN and its metadata
// API time to connect without changing DNS behavior for the rest of the app.
export const mediaAgent = new https.Agent({
  keepAlive: true,
  maxFreeSockets: 4,
  timeout: 30000,
  autoSelectFamilyAttemptTimeout: 8000,
});

export async function openMediaStream(url) {
  const source = new URL(url);
  if (source.origin !== "https://res.cloudinary.com" || source.username || source.password ||
      !source.pathname.includes("/authenticated/")) throw new Error("Invalid delivery URL");

  // https.get does not follow redirects. Only a complete response is eligible
  // for scanning, never an error document or a partial media range.
  const response = await new Promise((resolve, reject) => {
    const request = https.get(source, {
      agent: mediaAgent,
      signal: AbortSignal.timeout(180000),
    }, resolve);
    request.once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw Object.assign(new Error("Media delivery failed"), { code: "HTTP_" + response.statusCode });
  }
  return response;
}
