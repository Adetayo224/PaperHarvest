// Vercel Function: reports which store is in use and whether it answers.
import { handleHealth } from "../lib/handlers/health.js";

export function GET(request) { return handleHealth(request); }
