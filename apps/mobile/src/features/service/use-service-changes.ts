import type { ServiceRef } from "@opsifier/client";
import type { ActionEntry } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useServer, useTopic } from "../../state/ServerContext";

/** Reads again all that is shown of a service, a moment after one of its Actions moved. */
export function useServiceChanges({ project, service }: ServiceRef): void {
  const { server } = useServer();
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
    },
    [],
  );
  useTopic<ActionEntry>("actions", (entry) => {
    if (entry?.projectName !== project || entry.serviceName !== service || timer.current !== null) {
      return;
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      queryClient
        .invalidateQueries({
          predicate: ({ queryKey }) =>
            queryKey[0] === server.id &&
            (queryKey[1] === "projects" || (queryKey[2] === project && queryKey[3] === service)),
        })
        .catch(() => undefined);
    }, 1_000);
  });
}
