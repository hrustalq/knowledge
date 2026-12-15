/**
 * Renders a component's children. A functional component so a container can
 * drop `<A2uiChildren :refs="refs" />` in its template and never import the
 * node that draws them — the render function comes from the surface by
 * injection, which is what keeps the component graph acyclic.
 */
import type { PropType } from 'vue'
import { defineComponent } from 'vue'
import type { A2uiChildRef } from '@knowledge/a2ui/surface'
import { useA2uiRender } from './injection'

export default defineComponent({
  name: 'A2uiChildren',
  props: {
    refs: { type: Array as PropType<A2uiChildRef[]>, default: () => [] },
  },
  setup(props) {
    const render = useA2uiRender()
    return () => render(props.refs)
  },
})
