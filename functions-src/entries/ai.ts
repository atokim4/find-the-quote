import { serve } from "../lib/deno.ts";
import { handleAi } from "../ai.ts";

serve(handleAi);
