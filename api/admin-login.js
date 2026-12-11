// Vercel Function behind /admin: the sign-in form (GET) and password check (POST).
import { handleLoginPage, handleLogin } from "../lib/handlers/admin.js";

export function GET(request) { return handleLoginPage(request); }
export function POST(request) { return handleLogin(request); }
