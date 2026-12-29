/**
 * `calculate`: arithmetic a small model gets wrong when it works it out in
 * its head. The expression is written by a model, and a model can be steered
 * by text it read, so nothing here ever hands that text to the JavaScript
 * engine: no eval, no Function, no vm, no import. A hand-written
 * recursive-descent parser reads digits, a decimal point, the operators
 * `+ - * / % ^`, parentheses and spaces, and refuses every other character.
 *
 * Limits a caller must know:
 * - Numbers are IEEE-754 doubles. A result is shown to 15 significant digits,
 *   which hides the usual 0.1 + 0.2 noise and is still not exact decimal
 *   arithmetic: do not use it for money that must balance to the cent across
 *   many operations. A whole number beyond 2^53 is marked approximate.
 * - `%` is the remainder of a division, with the sign of the left operand
 *   (-7 % 3 is -1). It is not "percent".
 * - No scientific notation (1e3), no thousands separators (1,000), no
 *   functions, no names, no variables.
 */

export const MAX_EXPRESSION_CHARS = 200;
// Parentheses, signs and exponents each recurse; this bounds the stack whatever the input.
const MAX_DEPTH = 32;

export class CalculationError extends Error {}

/** Evaluate an arithmetic expression. Returns a finite number or throws CalculationError. */
export function evaluate(expression) {
  if (typeof expression !== 'string') throw new CalculationError('expression must be text');
  if (expression.length > MAX_EXPRESSION_CHARS) {
    throw new CalculationError(`expression is ${expression.length} characters; at most ${MAX_EXPRESSION_CHARS} are read`);
  }
  if (!expression.trim()) throw new CalculationError('expression is empty');

  let at = 0;
  const skipSpaces = () => { while (expression[at] === ' ' || expression[at] === '\t') at++; };
  const peek = () => { skipSpaces(); return expression[at]; };
  const unexpected = () => {
    skipSpaces();
    if (at >= expression.length) return new CalculationError('expression ends early: a number or "(" is missing');
    return new CalculationError(
      `unexpected ${JSON.stringify(expression[at])} at position ${at + 1}: only numbers, + - * / % ^ and parentheses are read`
    );
  };
  const deeper = (depth) => {
    if (depth > MAX_DEPTH) throw new CalculationError(`expression is nested more than ${MAX_DEPTH} levels deep`);
    return depth;
  };
  const checked = (value, what) => {
    if (Number.isNaN(value)) throw new CalculationError(`${what} has no real-number result`);
    if (!Number.isFinite(value)) throw new CalculationError(`${what} overflows: the result is too large to represent`);
    return value;
  };

  // sum := product (('+' | '-') product)*
  function sum(depth) {
    let value = product(depth);
    for (;;) {
      const op = peek();
      if (op !== '+' && op !== '-') return value;
      at++;
      const right = product(depth);
      value = checked(op === '+' ? value + right : value - right, op === '+' ? 'addition' : 'subtraction');
    }
  }

  // product := signed (('*' | '/' | '%') signed)*
  function product(depth) {
    let value = signed(depth);
    for (;;) {
      const op = peek();
      if (op !== '*' && op !== '/' && op !== '%') return value;
      at++;
      const right = signed(depth);
      if (op !== '*' && right === 0) throw new CalculationError(op === '/' ? 'division by zero' : 'remainder of a division by zero');
      value = checked(op === '*' ? value * right : op === '/' ? value / right : value % right, 'multiplication or division');
    }
  }

  // signed := ('-' | '+') signed | power      so -2^2 is -(2^2) = -4, as in mathematics
  function signed(depth) {
    const op = peek();
    if (op === '-' || op === '+') {
      at++;
      const value = signed(deeper(depth + 1));
      return op === '-' ? -value : value;
    }
    return power(depth);
  }

  // power := primary ('^' signed)?            right-associative: 2^3^2 is 2^(3^2); 2^-1 is 0.5
  function power(depth) {
    const base = primary(depth);
    if (peek() !== '^') return base;
    at++;
    const exponent = signed(deeper(depth + 1));
    return checked(base ** exponent, 'exponentiation');
  }

  // primary := number | '(' sum ')'
  function primary(depth) {
    const char = peek();
    if (char === '(') {
      at++;
      const value = sum(deeper(depth + 1));
      if (peek() !== ')') throw at >= expression.length ? new CalculationError('a closing ")" is missing') : unexpected();
      at++;
      return value;
    }
    return number();
  }

  // number := digits ('.' digits)? | '.' digits
  function number() {
    skipSpaces();
    const start = at;
    while (isDigit(expression[at])) at++;
    if (expression[at] === '.') {
      at++;
      const fraction = at;
      while (isDigit(expression[at])) at++;
      if (at === fraction) { at = start; throw unexpected(); }
    }
    if (at === start) throw unexpected();
    return checked(Number(expression.slice(start, at)), 'that number');
  }

  const value = sum(0);
  if (peek() !== undefined) throw unexpected();
  return value;
}

function isDigit(char) {
  return char !== undefined && char >= '0' && char <= '9';
}

/** A result as text: 15 significant digits, and a plain warning where a double stops being exact. */
export function formatNumber(value) {
  const rounded = Number(value.toPrecision(15));
  const text = String(Object.is(rounded, -0) ? 0 : rounded);
  return Number.isInteger(rounded) && Math.abs(rounded) > Number.MAX_SAFE_INTEGER
    ? `${text} (approximate: too large to be exact)`
    : text;
}

export const calculate = {
  name: 'calculate',
  description:
    'Evaluate an arithmetic expression exactly as written and return the number. Use it for any calculation instead of ' +
    'working it out yourself. Reads only numbers (decimals allowed), the operators + - * / % ^, and parentheses. ' +
    '% is the remainder of a division, not percent: write 15 percent of 240 as 240 * 15 / 100. ' +
    'No thousands separators, no units, no names: write 1200 * 12, not "1,200 x 12 months".',
  parameters: {
    type: 'object',
    required: ['expression'],
    properties: {
      expression: { type: 'string', maxLength: MAX_EXPRESSION_CHARS, description: 'The arithmetic to evaluate, for example (1250 - 300) * 12 / 100' },
    },
  },
  run({ args }) {
    const text = formatNumber(evaluate(args.expression));
    return { result: `${args.expression.trim()} = ${text}`, summary: text };
  },
};
