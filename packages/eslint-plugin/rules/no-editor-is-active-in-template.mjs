function propertyName(member) {
  if (member.type !== 'MemberExpression') return undefined
  return member.computed ? member.property.value : member.property.name
}

export default {
  meta: {
    type: 'problem',
    messages: { reactiveRead: 'Read the editor format snapshot in the template. Calling isActive() subscribes rendering to editor transactions.' },
  },
  create(context) {
    return context.sourceCode.parserServices.defineTemplateBodyVisitor({
      CallExpression(node) {
        if (propertyName(node.callee) !== 'isActive') return
        const receiver = node.callee.object
        if (receiver.name === 'editor' || propertyName(receiver) === 'editor') {
          context.report({ node, messageId: 'reactiveRead' })
        }
      },
    })
  },
}
