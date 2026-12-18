import { config } from "./config.js";

export const TRIBUTE_URL = "https://t.me/tribute/app?startapp=s1a2A";

export function supportUrl() {
  return `https://wa.me/${config.SUPPORT_PHONE.replace(/\D/g, "")}`;
}
