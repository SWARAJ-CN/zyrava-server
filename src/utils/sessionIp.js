import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export function readSessionIp(req, secret = process.env.SIGNIN_IP_SECRET) {
  const header = req.get("x-zyrava-session-ip");
  if (secret && header && header.length < 160) {
    const [time, ip, signature, extra] = header.split("|");
    if (
      extra === undefined &&
      /^\d{13}$/.test(time) &&
      Math.abs(Date.now() - Number(time)) < 60000 &&
      isIP(ip ?? "") &&
      /^[a-f0-9]{64}$/.test(signature ?? "")
    ) {
      const expected = createHmac("sha256", secret)
        .update(time + "|" + ip)
        .digest();
      if (timingSafeEqual(expected, Buffer.from(signature, "hex"))) return ip;
    }
  }
  return (req.ip ?? "").slice(0, 64);
}
