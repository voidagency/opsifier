import * as WebBrowser from "expo-web-browser";
import { Fragment, useMemo } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { type Block, type Inline, readMarkdown } from "../../lib/markdown";
import { monoFont, space, usePalette } from "../theme";

function Inlines({ inlines }: { inlines: readonly Inline[] }) {
  const palette = usePalette();
  return inlines.map((inline, index) => {
    // An answer is read whole each time: the place of its words is what tells them apart.
    const key = `${index}-${inline.kind}`;
    if (inline.kind === "code") {
      return (
        <Text key={key} style={[styles.code, { backgroundColor: palette.wash }]}>
          {` ${inline.text} `}
        </Text>
      );
    }
    if (inline.kind === "link") {
      return (
        <Text
          key={key}
          accessibilityRole="link"
          style={[styles.link, { color: palette.accent }]}
          onPress={() => {
            WebBrowser.openBrowserAsync(inline.href).catch(() => undefined);
          }}
        >
          {inline.text}
        </Text>
      );
    }
    return (
      <Text
        key={key}
        style={[
          inline.bold === true && styles.bold,
          inline.italic === true && styles.italic,
          inline.struck === true && styles.struck,
        ]}
      >
        {inline.text}
      </Text>
    );
  });
}

function BlockView({ block }: { block: Block }) {
  const palette = usePalette();
  const ink = { color: palette.ink };
  switch (block.kind) {
    case "paragraph":
      return (
        <Text style={[styles.text, ink]} selectable>
          <Inlines inlines={block.inlines} />
        </Text>
      );
    case "heading":
      return (
        <Text
          style={[styles.text, styles.heading, { fontSize: block.level <= 2 ? 18 : 16 }, ink]}
          accessibilityRole="header"
        >
          <Inlines inlines={block.inlines} />
        </Text>
      );
    case "code":
      return (
        <ScrollView horizontal style={[styles.codeBlock, { backgroundColor: palette.logBg }]}>
          <Text style={[styles.codeText, { color: palette.logInk }]} selectable>
            {block.text}
          </Text>
        </ScrollView>
      );
    case "quote":
      return (
        <View style={[styles.quote, { borderLeftColor: palette.rule }]}>
          <Blocks blocks={block.blocks} />
        </View>
      );
    case "list":
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: an item is its place in the list
            <View key={index} style={[styles.item, { paddingLeft: item.depth * space.lg }]}>
              <Text style={[styles.text, { color: palette.muted }]}>
                {item.ticked === null ? item.marker : item.ticked ? "☑" : "☐"}
              </Text>
              <Text style={[styles.text, styles.itemText, ink]} selectable>
                <Inlines inlines={item.inlines} />
              </Text>
            </View>
          ))}
        </View>
      );
    case "table":
      return (
        <ScrollView horizontal>
          <View style={[styles.table, { borderColor: palette.rule }]}>
            {[block.header, ...block.rows].map((row, line) => (
              <View
                // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place in the table
                key={line}
                style={[styles.tableRow, line > 0 && styles.tableLine, { borderColor: palette.rule }]}
              >
                {row.map((cell, column) => (
                  <Text
                    // biome-ignore lint/suspicious/noArrayIndexKey: a cell is its place in the row
                    key={column}
                    style={[styles.text, styles.cell, ink, line === 0 && styles.bold]}
                  >
                    <Inlines inlines={cell} />
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case "rule":
      return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: palette.rule }} />;
  }
}

function Blocks({ blocks }: { blocks: readonly Block[] }) {
  return blocks.map((block, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: an answer is read whole each time
    <Fragment key={index}>
      <BlockView block={block} />
    </Fragment>
  ));
}

/** An answer written in Markdown, drawn with the phone's own texts. */
export function MarkdownView({ text }: { text: string }) {
  const blocks = useMemo(() => readMarkdown(text), [text]);
  return (
    <View style={styles.blocks}>
      <Blocks blocks={blocks} />
    </View>
  );
}

const styles = StyleSheet.create({
  blocks: { gap: space.sm + 2 },
  text: { fontSize: 16, lineHeight: 23 },
  heading: { fontWeight: "700", marginTop: space.xs },
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  struck: { textDecorationLine: "line-through" },
  link: { textDecorationLine: "underline" },
  code: { fontFamily: monoFont, fontSize: 14 },
  codeBlock: { borderRadius: 8, padding: space.md },
  codeText: { fontFamily: monoFont, fontSize: 13, lineHeight: 19, paddingRight: space.xl },
  quote: { borderLeftWidth: 3, paddingLeft: space.md },
  list: { gap: 4 },
  item: { flexDirection: "row", gap: space.sm },
  itemText: { flex: 1 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, overflow: "hidden" },
  tableRow: { flexDirection: "row" },
  tableLine: { borderTopWidth: StyleSheet.hairlineWidth },
  cell: { width: 150, padding: space.sm, fontSize: 14, lineHeight: 20 },
});
