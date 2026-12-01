import { createClient } from 'npm:@supabase/supabase-js@2'

import { handle } from './handler.ts'

const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { persistSession: false, autoRefreshToken: false },
})
const companyGuid = '7e591c08-ef40-4a21-bff2-3b1a20b26ad8'

Deno.serve((request) => handle(request, Deno.env.get('TALLY_CONNECTOR_TOKEN') ?? '', async (action, run, payload) =>
  admin.rpc('tally_sync', { p_action: action, p_guid: companyGuid, p_run: run, p_payload: payload })))
