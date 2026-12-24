import { serve } from "../lib/deno.ts";
import { handleAccount } from "../account.ts";

serve(handleAccount);
