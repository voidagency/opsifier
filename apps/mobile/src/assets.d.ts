/** Metro turns an imported image into a reference React Native's Image understands. */
declare module "*.png" {
  const source: import("react-native").ImageSourcePropType;
  export default source;
}
