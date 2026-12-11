// Vercel Function behind /admin/logout: clears the admin session cookie.
import { handleLogout } from "../lib/handlers/admin.js";

export function POST(request) { return handleLogout(request); }
export function GET(request) { return handleLogout(request); }
