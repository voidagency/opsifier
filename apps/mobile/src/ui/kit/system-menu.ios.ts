import { ActionSheetIOS } from "react-native";
import type { SystemMenu } from "./system-menu";

export const showSystemMenu = (menu: SystemMenu): void => {
  const destructive = menu.items.flatMap((item, index) => (item.destructive === true ? [index] : []));
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: menu.title,
      options: [...menu.items.map((item) => item.label), menu.cancel],
      cancelButtonIndex: menu.items.length,
      ...(destructive.length === 0 ? {} : { destructiveButtonIndex: destructive }),
    },
    (index) => menu.items[index]?.onPress(),
  );
};
