import { serve } from "../lib/deno.ts";
import { handleBilling } from "../billing.ts";

serve(handleBilling);
