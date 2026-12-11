// Vercel Function behind /admin/stats (password: ADMIN_PASSWORD).
import { handleAdmin } from "../lib/handlers/admin.js";

export function GET(request) { return handleAdmin(request); }
