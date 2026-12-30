export interface Clock { nowSec(): number }
export class SystemClock implements Clock {
  nowSec(): number { return Math.floor(Date.now() / 1000); }
}
