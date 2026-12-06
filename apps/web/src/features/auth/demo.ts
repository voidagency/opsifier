import { demoAccount } from "@opsifier/contract";
import { ApiError, api } from "../../lib/api";

/**
 * The account of a public demonstration, or null on any other panel. Readable signed out, for the
 * sign-in page, which shows it to every visitor.
 */
export const demoAccountQuery = {
  queryKey: ["auth", "demo"] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    try {
      return await api.get("/auth/demo", { schema: demoAccount, signal });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  },
  staleTime: 5 * 60_000,
  retry: false,
};
