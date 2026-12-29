import { Fragment, type ReactNode } from "react";
import { EmptyRow, Separator } from "../components";

/** The rows of a list, a line between two, or what to say when there is none. */
export function Rows<Item>({
  items,
  keyOf,
  empty,
  children,
}: {
  items: readonly Item[];
  keyOf: (item: Item) => string;
  empty?: string;
  children: (item: Item) => ReactNode;
}) {
  if (items.length === 0) {
    return empty === undefined ? null : <EmptyRow text={empty} />;
  }
  return items.map((item, index) => (
    <Fragment key={keyOf(item)}>
      {index > 0 ? <Separator /> : null}
      {children(item)}
    </Fragment>
  ));
}
