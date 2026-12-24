import { serve } from "../lib/deno.ts";
import { handleWebhook } from "../webhook.ts";

serve(handleWebhook);
