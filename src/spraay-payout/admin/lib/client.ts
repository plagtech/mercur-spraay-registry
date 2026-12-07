// DO NOT ADD THIS TO registry.json - internal use only for type checking in this registry.
// Installed projects already provide `admin/lib/client.ts` (the admin app's typed Mercur client).
import { createClient, InferClient } from "@mercurjs/client"
import { Routes } from "../../../../.mercur"

declare const __BACKEND_URL__: string

export const client: InferClient<Routes> = createClient({
  baseUrl: __BACKEND_URL__,
  fetchOptions: {
    credentials: "omit",
  },
})
