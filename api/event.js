// Vercel Function: records anonymous usage events for /admin/stats.
import { handleEvent } from "../lib/handlers/event.js";

export function POST(request) { return handleEvent(request); }
