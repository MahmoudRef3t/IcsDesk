// Maps browser KeyboardEvent.code values to nut-js Key enum members.
const TABLE = {
  Enter: 'Enter', NumpadEnter: 'Enter', Space: 'Space', Backspace: 'Backspace', Tab: 'Tab',
  Escape: 'Escape', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
  PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  ShiftLeft: 'LeftShift', ShiftRight: 'RightShift',
  ControlLeft: 'LeftControl', ControlRight: 'RightControl',
  AltLeft: 'LeftAlt', AltRight: 'RightAlt',
  MetaLeft: 'LeftSuper', MetaRight: 'RightSuper',
  CapsLock: 'CapsLock', ContextMenu: 'Menu', PrintScreen: 'Print',
  Minus: 'Minus', Equal: 'Equal', BracketLeft: 'LeftBracket', BracketRight: 'RightBracket',
  Backslash: 'Backslash', Semicolon: 'Semicolon', Quote: 'Quote', Comma: 'Comma',
  Period: 'Period', Slash: 'Slash', Backquote: 'Grave',
  NumpadAdd: 'Add', NumpadSubtract: 'Subtract', NumpadMultiply: 'Multiply', NumpadDivide: 'Divide',
  NumpadDecimal: 'Decimal'
};

function codeToKey(Key, code) {
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return Key[m[1]];
  if ((m = /^Digit(\d)$/.exec(code))) return Key['Num' + m[1]];
  if ((m = /^Numpad(\d)$/.exec(code))) return Key['NumPad' + m[1]];
  if ((m = /^F(\d{1,2})$/.exec(code))) return Key['F' + m[1]];
  return TABLE[code] ? Key[TABLE[code]] : undefined;
}
module.exports = { codeToKey };
