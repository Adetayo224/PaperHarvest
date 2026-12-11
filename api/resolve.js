// Vercel Function: finds an open access PDF for a DOI through Unpaywall.
import { handleResolve } from "../lib/handlers/resolve.js";

export function GET(request) { return handleResolve(request); }
