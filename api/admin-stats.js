// Vercel Function behind /admin/stats (needs a session from /admin).
import { handleAdmin } from "../lib/handlers/admin.js";

export function GET(request) { return handleAdmin(request); }
