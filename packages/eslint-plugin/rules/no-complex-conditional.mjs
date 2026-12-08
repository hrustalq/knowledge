const isNull = (node) => node.type === 'Literal' && node.value === null

export default {
  meta: {
    type: 'suggestion',
    messages: {
      spread: 'Build this object explicitly instead of hiding a conditional in a spread.',
      return: 'Use a guard clause instead of returning an object-or-null ternary.',
    },
  },
  create(context) {
    const ConditionalExpression = (node) => {
      if (node.parent?.type === 'SpreadElement') {
        context.report({ node, messageId: 'spread' })
      }
      if (
        node.parent?.type === 'ReturnStatement' &&
        ((isNull(node.consequent) && node.alternate.type === 'ObjectExpression') ||
          (isNull(node.alternate) && node.consequent.type === 'ObjectExpression'))
      ) {
        context.report({ node, messageId: 'return' })
      }
    }
    const services = context.sourceCode.parserServices
    return services?.defineTemplateBodyVisitor
      ? services.defineTemplateBodyVisitor({ ConditionalExpression }, { ConditionalExpression })
      : { ConditionalExpression }
  },
}
