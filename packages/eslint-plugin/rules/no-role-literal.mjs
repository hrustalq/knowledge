const ROLE_LITERALS = new Set(['admin', 'editor', 'viewer', 'guest'])
const unchain = (n) => (n?.type === 'ChainExpression' ? n.expression : n)
const isRoleRead = (n) =>
  unchain(n)?.type === 'MemberExpression' && !unchain(n).computed && ['role', 'myRole'].includes(unchain(n).property.name)
const isRoleLiteral = (n) => n?.type === 'Literal' && ROLE_LITERALS.has(n.value)
export default {
  meta: {
    type: 'problem',
    messages: {
      role: 'Ask the API, not the role: read usePermission(\'<resource>:<action>\') from @/stores/permissions. A role shown as a label belongs in ROLE_LABELS (eslint.config.js).',
    },
  },
  create(context) {
    const BinaryExpression = (node) => {
      if (!['==', '===', '!=', '!=='].includes(node.operator)) return
      if ((isRoleRead(node.left) && isRoleLiteral(node.right)) || (isRoleRead(node.right) && isRoleLiteral(node.left))) {
        context.report({ node, messageId: 'role' })
      }
    }
    const services = context.sourceCode.parserServices
    return services?.defineTemplateBodyVisitor
      ? services.defineTemplateBodyVisitor({ BinaryExpression }, { BinaryExpression })
      : { BinaryExpression }
  },
}
