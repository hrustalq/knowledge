import noComplexConditional from './rules/no-complex-conditional.mjs'
import noEditorIsActiveInTemplate from './rules/no-editor-is-active-in-template.mjs'
import noRoleLiteral from './rules/no-role-literal.mjs'

export { default as functionQuality } from './function-quality.mjs'

export default {
  rules: {
    'no-complex-conditional': noComplexConditional,
    'no-editor-is-active-in-template': noEditorIsActiveInTemplate,
    'no-role-literal': noRoleLiteral,
  },
}
