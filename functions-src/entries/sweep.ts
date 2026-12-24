import { serve } from "../lib/deno.ts";
import { handleSweep } from "../sweep.ts";

serve(handleSweep);
