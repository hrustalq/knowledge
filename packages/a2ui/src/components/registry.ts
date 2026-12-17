/**
 * Which Vue component draws which catalog component.
 *
 * The package ships the domain-free half of the catalog. `Graph`, `Activity`, `MergeRequest`
 * and `Search` are the app's own entities (a package may not import an app),
 * so the app passes them in `components` and they win over anything here.
 */
import ButtonNode from './basic/ButtonNode.vue'
import CardNode from './basic/CardNode.vue'
import CheckBoxNode from './basic/CheckBoxNode.vue'
import ChoicePickerNode from './basic/ChoicePickerNode.vue'
import ColumnNode from './basic/ColumnNode.vue'
import DividerNode from './basic/DividerNode.vue'
import IconNode from './basic/IconNode.vue'
import ImageNode from './basic/ImageNode.vue'
import ListNode from './basic/ListNode.vue'
import RowNode from './basic/RowNode.vue'
import TabsNode from './basic/TabsNode.vue'
import TextFieldNode from './basic/TextFieldNode.vue'
import TextNode from './basic/TextNode.vue'
import type { A2uiComponentRegistry } from './injection'

/** Everything the package can draw on its own, keyed by its catalog name. */
export const basicA2uiComponents: A2uiComponentRegistry = {
  Text: TextNode,
  Column: ColumnNode,
  Row: RowNode,
  List: ListNode,
  Card: CardNode,
  Divider: DividerNode,
  Button: ButtonNode,
  TextField: TextFieldNode,
  CheckBox: CheckBoxNode,
  ChoicePicker: ChoicePickerNode,
  Tabs: TabsNode,
  Icon: IconNode,
  Image: ImageNode,
}
