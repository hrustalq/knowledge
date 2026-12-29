/**
 * The catalog: the closed vocabulary a surface is written in.
 *
 * It is one value, read from both sides — the agent compiles the model's
 * output against it (a component or property not declared here is refused
 * before the client ever sees it) and the skill prompt is generated from it
 * (so the model is told exactly what the renderer can draw).
 *
 * `components` describes what the renderer draws. Every component except the
 * Knowledge-domain components is implemented
 * in this package (`src/components`); domain views are supplied by the app
 * through the renderer's registry, because they are the app's own components
 * and a package may not import an app.
 */
import { A2UI_FUNCTION_NAMES } from '@knowledge/a2ui/functions'

/** The catalog id a `createSurface` message points at. */
export const KNOWLEDGE_A2UI_CATALOG_ID = 'https://knowledge.hrustalq.dev/a2ui/catalog/v1/catalog.json'

export type A2uiPropType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'any'

/** One property a component accepts. Everything but `required` is told to the model. */
export interface A2uiPropSpec {
  type: A2uiPropType
  description: string
  /** The only literal values accepted (`variant`, `align`, …). */
  values?: readonly string[]
  required?: boolean
  /** Children are component ids, not data — the validator checks them against the surface. */
  children?: 'one' | 'many'
}

export interface A2uiComponentSpec {
  name: string
  description: string
  props: Record<string, A2uiPropSpec>
}

export interface A2uiFunctionSpec {
  name: string
  description: string
  /** What it returns, in a word — the prompt needs it for signatures. */
  returns: string
}

export interface A2uiCatalog {
  catalogId: string
  protocolVersion: '1.0'
  title: string
  components: Record<string, A2uiComponentSpec>
  functions: Record<string, A2uiFunctionSpec>
}

/** The two props every component carries, exactly as the A2UI basic catalog names them. */
export const A2UI_CONTAINER_PROPS: Record<string, A2uiPropSpec> = {
  child: { type: 'string', description: 'Id of the single component this one wraps.', children: 'one' },
  children: { type: 'array', description: 'Ids of the child components, in order.', children: 'many' },
}

const JUSTIFY = ['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly'] as const
const ALIGN = ['start', 'center', 'end', 'stretch'] as const

const COMPONENTS: Record<string, A2uiComponentSpec> = {
  Text: {
    name: 'Text',
    description: 'A paragraph of text. Supports simple Markdown (emphasis, inline code) — no HTML, images or links.',
    props: {
      text: { type: 'string', description: 'The text to display.', required: true },
      variant: { type: 'string', description: 'Text style.', values: ['caption', 'body'] },
    },
  },
  Column: {
    name: 'Column',
    description: 'Lays children out vertically. Nest Rows inside for a grid.',
    props: {
      ...A2UI_CONTAINER_PROPS,
      justify: { type: 'string', description: 'Vertical distribution of the children.', values: JUSTIFY },
      align: { type: 'string', description: 'Horizontal alignment of the children.', values: ALIGN },
    },
  },
  Row: {
    name: 'Row',
    description: 'Lays children out horizontally.',
    props: {
      ...A2UI_CONTAINER_PROPS,
      justify: { type: 'string', description: 'Horizontal distribution of the children.', values: JUSTIFY },
      align: { type: 'string', description: 'Vertical alignment of the children.', values: ALIGN },
    },
  },
  List: {
    name: 'List',
    description:
      'Children in a list. `children` may be a template — `{"path": "/items", "componentId": "row"}` — which repeats ' +
      '`row` once per item; inside it `{"@path": "name"}` reads the item\'s own field and `{"@call": "@index"}` its position.',
    props: {
      ...A2UI_CONTAINER_PROPS,
      direction: { type: 'string', description: 'Stack direction.', values: ['vertical', 'horizontal'] },
      align: { type: 'string', description: 'Cross-axis alignment.', values: ALIGN },
    },
  },
  Card: {
    name: 'Card',
    description: 'A bordered surface around one child — the frame for a group of related things.',
    props: {
      child: { type: 'string', description: 'Id of the component inside the card.', children: 'one', required: true },
    },
  },
  Divider: {
    name: 'Divider',
    description: 'A line separating two groups of components.',
    props: {
      axis: { type: 'string', description: 'Orientation.', values: ['horizontal', 'vertical'] },
    },
  },
  Button: {
    name: 'Button',
    description:
      'A clickable action. Its `child` is the label (usually a Text). An `action.event` sends ' +
      '`{name, context}` back to you as the next turn; an `action.functionCall` runs `openUrl` locally.',
    props: {
      child: { type: 'string', description: 'Id of the label component.', children: 'one', required: true },
      variant: { type: 'string', description: 'Button emphasis.', values: ['default', 'primary', 'borderless'] },
      action: { type: 'object', description: '`{"event": {"name": "…", "context": {…}}}` or `{"functionCall": {"call": "openUrl", "args": {…}}}`.' },
    },
  },
  TextField: {
    name: 'TextField',
    description: 'A single-line or multi-line text input. Bind `value` to a path to receive what the person typed.',
    props: {
      label: { type: 'string', description: 'Label above the field.' },
      value: { type: 'string', description: 'Current value — usually a `{"@path": …}` binding.' },
      placeholder: { type: 'string', description: 'Placeholder text.' },
      variant: { type: 'string', description: 'Input kind.', values: ['shortText', 'longText', 'number', 'obscured'] },
    },
  },
  CheckBox: {
    name: 'CheckBox',
    description: 'A tick box. Bind `value` to a path to receive the tick.',
    props: {
      label: { type: 'string', description: 'Label beside the box.' },
      value: { type: 'boolean', description: 'Ticked or not — usually a `{"@path": …}` binding.' },
    },
  },
  ChoicePicker: {
    name: 'ChoicePicker',
    description: 'Pick one or several options from a list. Bind `value` to a path to receive the choice(s).',
    props: {
      label: { type: 'string', description: 'Label above the options.' },
      options: { type: 'array', description: '`[{ "label": "…", "value": "…" }]`.', required: true },
      value: { type: 'array', description: 'The selected value(s) — usually a `{"@path": …}` binding.' },
      variant: { type: 'string', description: 'One choice or many.', values: ['mutuallyExclusive', 'multipleSelection'] },
    },
  },
  Tabs: {
    name: 'Tabs',
    description: 'Tabbed sections. `tabs` is `[{ "title": "…", "child": "componentId" }]`.',
    props: {
      tabs: { type: 'array', description: 'The tabs, each naming the component it shows.', required: true },
    },
  },
  Icon: {
    name: 'Icon',
    description: 'A small icon by name (a Lucide name, e.g. `search`, `file-text`, `check`).',
    props: {
      name: { type: 'string', description: 'Icon name.', required: true },
    },
  },
  Image: {
    name: 'Image',
    description: 'An image by URL.',
    props: {
      url: { type: 'string', description: 'Image URL.', required: true },
      description: { type: 'string', description: 'Alt text.' },
      fit: { type: 'string', description: 'How the image fills its box.', values: ['contain', 'cover', 'fill'] },
    },
  },
  BoardTask: {
    name: 'BoardTask',
    description: 'Show a live native board item with its task editor. Use the IDs returned by board_read or board_save.',
    props: {
      projectId: { type: 'string', description: 'Project UUID.', required: true },
      taskId: { type: 'number', description: 'Board task number without #.', required: true },
    },
  },
  ProjectBoard: {
    name: 'ProjectBoard',
    description: 'Browse a live project board and let the user open, add and edit tasks.',
    props: {
      projectId: { type: 'string', description: 'Project UUID from board_read.', required: true },
    },
  },
  MergeRequest: {
    name: 'MergeRequest',
    description: 'Interactive review of one merge request. Include only when asking the user to review or act on it, never for a lookup.',
    props: {
      number: { type: 'number', description: 'Merge request number without the ! prefix.', required: true },
    },
  },
  Graph: {
    name: 'Graph',
    description:
      'The knowledge graph of one document, drawn by the product\'s own graph view. Rendered by the app, not the package.',
    props: {
      documentId: { type: 'string', description: 'The document whose relations to draw.', required: true },
    },
  },
  Activity: {
    name: 'Activity',
    description: 'The live activity stream of a document or of the whole workspace. Rendered by the app.',
    props: {
      documentId: { type: 'string', description: 'Document to scope to; omit for the whole workspace.' },
    },
  },
  Search: {
    name: 'Search',
    description: 'A pre-filled, auto-running search box over the knowledge base. Rendered by the app.',
    props: {
      query: { type: 'string', description: 'The query to pre-fill and run.', required: true },
    },
  },
}

/** One line per function — the prompt's whole function surface. */
const FUNCTION_DESCRIPTIONS: Record<string, string> = {
  formatString: 'Interpolate data model pointers: `${/path}` inside a string.',
  formatNumber: 'Format a number, optionally with `decimals` and `grouping`.',
  formatCurrency: 'Format an amount with a `currency` code.',
  formatDate: 'Format a date with a TR35 `format` pattern (e.g. `MMM dd, yyyy`).',
  pluralize: 'Pick `zero`/`one`/`two`/`few`/`many`/`other` by the count in `value`.',
  required: 'Validation: the value is present.',
  length: 'Validation: string or array length within `min`/`max`.',
  numeric: 'Validation: a number within `min`/`max`.',
  email: 'Validation: a valid email address.',
  regex: 'Validation: the value matches `pattern`.',
  and: 'Logical AND over `values`.',
  or: 'Logical OR over `values`.',
  not: 'Logical NOT of `value`.',
  openUrl: 'Open a URL (only as a button action).',
}

const FUNCTION_RETURNS: Record<string, string> = {
  required: 'validationResult',
  length: 'validationResult',
  numeric: 'validationResult',
  email: 'validationResult',
  regex: 'validationResult',
  and: 'boolean',
  or: 'boolean',
  not: 'boolean',
  openUrl: 'void',
}

const FUNCTIONS: Record<string, A2uiFunctionSpec> = Object.fromEntries(
  A2UI_FUNCTION_NAMES.map((name) => [
    name,
    {
      name,
      description: FUNCTION_DESCRIPTIONS[name] ?? 'Catalog function.',
      returns: FUNCTION_RETURNS[name] ?? 'string',
    },
  ]),
)

/** The one catalog this package ships. */
export const knowledgeCatalog: A2uiCatalog = {
  catalogId: KNOWLEDGE_A2UI_CATALOG_ID,
  protocolVersion: '1.0',
  title: 'Knowledge assistant catalog',
  components: COMPONENTS,
  functions: FUNCTIONS,
}
