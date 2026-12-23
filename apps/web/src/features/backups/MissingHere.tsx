import { useQuery } from "@tanstack/react-query";
import { MissingDestinations } from "../nodes/MissingDestinations";
import { serviceQuery } from "../services/api";

/** The panel's destinations that the server of this service was not given, under the choice of one. */
export function MissingHere({ project, service }: { project: string; service: string }) {
  const { data } = useQuery(serviceQuery(project, service));
  return <MissingDestinations node={data?.node} />;
}
