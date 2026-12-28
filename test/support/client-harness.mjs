/**
 * Test doubles for DSH's shared UI primitives. The plugin bundle resolves them
 * through the page's module loader; tests inject these stand-ins to inspect
 * the element tree and wiring without a DOM.
 */

function normalizeChildren(children) {
  if (children === undefined || children === null) return []
  return Array.isArray(children) ? children : [children]
}

function primitiveStub(name) {
  const Primitive = function PrimitiveStub(props) {
    return { type: Primitive, props: props ?? {}, children: normalizeChildren(props?.children) }
  }
  Object.defineProperty(Primitive, 'name', { value: name })
  return Primitive
}

/** Shared primitives the bundle receives from the page's module table. */
export function makePrimitivesStub() {
  return {
    Button: primitiveStub('Button'),
    Checkbox: primitiveStub('Checkbox'),
    CodeBlock: primitiveStub('CodeBlock'),
    IconChevronDownOutlineRegular: primitiveStub('IconChevronDownOutlineRegular'),
    IconChevronUpOutlineRegular: primitiveStub('IconChevronUpOutlineRegular'),
    IconPlusOutlineRegular: primitiveStub('IconPlusOutlineRegular'),
    IconTrashOutlineRegular: primitiveStub('IconTrashOutlineRegular'),
    InlineEditor: primitiveStub('InlineEditor'),
    Input: primitiveStub('Input'),
    Switch: primitiveStub('Switch'),
    Tag: primitiveStub('Tag'),
  }
}

export { normalizeChildren }
