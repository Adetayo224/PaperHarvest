// Vercel Function: searches every provider in turn. See lib/handlers/search.js.
import { handleSearch } from "../lib/handlers/search.js";

export function GET(request) { return handleSearch(request); }
