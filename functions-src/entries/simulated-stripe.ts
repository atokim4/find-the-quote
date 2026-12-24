import { serve } from "../lib/deno.ts";
import { handleSimulated } from "../simulated.ts";

serve(handleSimulated);
