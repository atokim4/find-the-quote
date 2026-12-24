import { serve } from "../lib/deno.ts";
import { handleDemo } from "../demo.ts";

serve(handleDemo);
