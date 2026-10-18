import { Decimal as DecimalLibrary } from 'decimal.js';

// Independent from the application's process-global precision. Raw operands are bounded
// to 128 characters; 512 digits cover products, differences and the bounded test matrix.
export const Decimal = DecimalLibrary.clone({ precision: 512, rounding: DecimalLibrary.ROUND_DOWN });
