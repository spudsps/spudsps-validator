// Upstream 1.6.0 consensus changes: token_quantity_precision (112189538) and
// validator_security_fixes (112385136).
import { beforeEach, describe, expect, test } from "vitest";
import { Fixture } from "./__tests__/fixture.mjs";
import { PriceFeedError } from "./repos/price_feed.mjs";
import { TRANSITION_POINTS } from "./repos/transitions.mjs";
import { ErrorType } from "./util/errors.mjs";
import { numberToScaled } from "./util/num.mjs";
import { roundPgNumeric, roundPriceForNumeric12_6 } from "./util/pg_numeric.mjs";

const PRECISION = TRANSITION_POINTS.token_quantity_precision;
const SECURITY = TRANSITION_POINTS.validator_security_fixes;

const fixture = new Fixture();

beforeEach(() => {
  fixture.restore();
  fixture.testHelper.insertDefaultConfiguration();
  fixture.load();
});

describe("token_quantity_precision", () => {
  const transfer = (qty: number, block_num: number) => {
    fixture.testHelper.setHiveAccount("alice");
    fixture.testHelper.setHiveAccount("bob");
    fixture.testHelper.setLiquidSPSBalance("alice", 1000);
    return fixture.opsHelper.processOp("token_transfer", "alice", { to: "bob", token: "SPS", qty }, { block_num });
  };

  test("accepts more than three decimals before the transition", () => {
    const [action] = transfer(211.07299849, PRECISION - 1);
    expect(action?.success).toBe(true);
  });

  test("drops a transfer with more than three decimals from the transition on", () => {
    expect(transfer(211.07299849, PRECISION)).toEqual([]);
  });

  test("accepts three decimals from the transition on", () => {
    const [action] = transfer(211.073, PRECISION);
    expect(action?.success).toBe(true);
  });

  test("virtual operations keep the legacy schema", () => {
    fixture.testHelper.setDummyToken("$SOURCE", 10);
    const actions = fixture.opsHelper.processVirtualOp("sm_sps", "$SOURCE", { action: "burn", params: { account: "$SOURCE", to: "$BURN", token: "SPS", qty: 1.23456 } }, { block_num: PRECISION });
    expect(actions).toHaveLength(1);
  });
});

describe("price feed safety policy", () => {
  const purchase = new Date("2026-12-04T00:00:00Z");

  beforeEach(() => {
    fixture.testHelper.insertBlock(PRECISION, purchase);
    for (const v of ["v1", "v2", "v3", "v4"]) fixture.testHelper.insertDummyValidator(v, true, 10);
  });

  const quote = (validator: string, token_price: number, block_time: Date) =>
    fixture.svc.priceFeed.addRawPriceEntry({ validator, token: "SPS", token_price, block_num: PRECISION, block_time });

  test("legacy median before the transition", () => {
    quote("v1", 1, purchase);
    expect(fixture.svc.priceFeed.getPriceAtPoint("SPS", purchase, PRECISION - 1)).toBe(1);
  });

  test("needs three fresh top-validator quotes from the transition on", () => {
    quote("v1", 1, purchase);
    quote("v2", 2, purchase);
    quote("outsider", 3, purchase);
    expect(() => fixture.svc.priceFeed.getPriceAtPoint("SPS", purchase, PRECISION)).toThrow(PriceFeedError);
  });

  test("ignores stale and future quotes", () => {
    quote("v1", 1, purchase);
    quote("v2", 2, purchase);
    quote("v3", 3, new Date(purchase.getTime() - 24 * 60 * 60 * 1000 - 1));
    expect(() => fixture.svc.priceFeed.getPriceAtPoint("SPS", purchase, PRECISION)).toThrow(PriceFeedError);
    quote("v3", 3, new Date(purchase.getTime() - 24 * 60 * 60 * 1000));
    expect(fixture.svc.priceFeed.getPriceAtPoint("SPS", purchase, PRECISION)).toBe(2);
  });
});

describe("validator_security_fixes", () => {
  test("stake_tokens_multi needs the active key", () => {
    fixture.testHelper.insertExistingAdmins(["admin"]);
    fixture.load();
    fixture.testHelper.setDummyToken("$SOURCE", 10);
    const payload = { token: "SPS", to_player: "admin", multi: [{ from: "$SOURCE", qty: 1 }] };
    const [before] = fixture.opsHelper.processOp("stake_tokens_multi", "admin", payload, { block_num: SECURITY - 1, is_active: false });
    expect(before.error?.code).not.toBe(ErrorType.ActiveKeyRequired);
    const [after] = fixture.opsHelper.processOp("stake_tokens_multi", "admin", payload, { block_num: SECURITY, is_active: false });
    expect(after.success).toBe(false);
    expect(after.error?.code).toBe(ErrorType.ActiveKeyRequired);
  });

  test("stake_tokens rejects a recipient over 50 characters at any block", () => {
    fixture.testHelper.setLiquidSPSBalance("alice", 10);
    const [action] = fixture.opsHelper.processOp("stake_tokens", "alice", { token: "SPS", to_player: `$${"X".repeat(60)}`, qty: 1 }, { block_num: SECURITY - 1 });
    expect(action.success).toBe(false);
    expect(action.error?.code).toBe(ErrorType.InvalidAccountLength);
  });

  test("update_validator rejects a post_url over 1024 code points, ignoring trailing spaces", () => {
    const ok = fixture.opsHelper.processOp("update_validator", "alice", { is_active: false, post_url: `${"a".repeat(1024)}   ` });
    expect(ok[0].success).toBe(true);
    const [bad] = fixture.opsHelper.processOp("update_validator", "alice", { is_active: false, post_url: "🍮".repeat(1025) });
    expect(bad.success).toBe(false);
    expect(bad.error?.code).toBe(ErrorType.InvalidValidatorUrl);
  });

  test("cancel_promise_multi is only supported from the transition", () => {
    expect(fixture.opsHelper.processOp("cancel_promise_multi", "alice", { type: "delegation_offer", ids: ["a"] }, { block_num: SECURITY - 1 })).toEqual([]);
    const [action] = fixture.opsHelper.processOp("cancel_promise_multi", "alice", { type: "delegation_offer", ids: ["a"] }, { block_num: SECURITY });
    expect(action.success).toBe(false);
    expect(action.error?.code).toBe(ErrorType.InvalidPromise);
  });

  test("price_feed prices must fit numeric(12,6) after rounding", () => {
    const payload = { updates: [{ token: "SPS", price: 0.0000004 }] };
    const [before] = fixture.opsHelper.processOp("price_feed", "v1", payload, { block_num: SECURITY - 1 });
    expect(before.success).toBe(true);
    const [after] = fixture.opsHelper.processOp("price_feed", "v1", payload, { block_num: SECURITY });
    expect(after.success).toBe(false);
    expect(after.error?.code).toBe(ErrorType.InvalidConfig);
  });

  test("validator ties rank bytewise from the transition on", () => {
    fixture.testHelper.insertDummyValidator("ab", true, 10);
    fixture.testHelper.insertDummyValidator("a-c", true, 10);
    const names = (orderAt?: number) => fixture.svc.validators.getValidators({}, orderAt).map((v) => v.account_name);
    expect(names(SECURITY - 1)).toEqual(["ab", "a-c"]);
    expect(names(SECURITY)).toEqual(["a-c", "ab"]);
    expect(names()).toEqual(["ab", "a-c"]);
  });
});

describe("exact unstaking installments", () => {
  const start = new Date("2026-12-01T00:00:00Z");
  const interval = 3600;

  const row = (total_unstaked: number, installmentsDue: number) => {
    fixture.state.unstaking.set({
      player: "alice",
      unstake_tx: "unstake-1",
      unstake_start_date: start,
      is_active: true,
      token: "SPS",
      total_qty: numberToScaled(1, 3),
      next_unstake_date: new Date(start.getTime() + installmentsDue * interval * 1000),
      total_unstaked: numberToScaled(total_unstaked, 3),
      unstaking_periods: 3,
      unstaking_interval_seconds: interval,
      cancel_tx: null,
    });
  };
  const params = (block_num: number, block_time: Date) =>
    (fixture.svc.unstaking.process({ block_num, block_time } as never)[0][1] as { json: { params: { unstake_amount: number; update: () => unknown } } }).json.params;

  test("legacy installments before the transition", () => {
    row(0, 1);
    expect(params(SECURITY - 1, new Date(start.getTime() + 2 * interval * 1000)).unstake_amount).toBe(0.333);
  });

  test("cumulative thousandths from the transition on", () => {
    row(0.666, 3);
    const p = params(SECURITY, new Date(start.getTime() + 4 * interval * 1000));
    expect(p.unstake_amount).toBe(0.334);
    p.update();
    expect(fixture.state.unstaking.lookupActive("alice", "SPS")).toBeFalsy();
  });

  test("a paid installment reschedules with a zero payout", () => {
    row(0.333, 1);
    const blockTime = new Date(start.getTime() + 1 * interval * 1000 + 1);
    const p = params(SECURITY, blockTime);
    expect(p.unstake_amount).toBe(0);
    const log = p.update() as { data: { next_unstake_date: Date } };
    expect(log.data.next_unstake_date).toEqual(new Date(start.getTime() + 2 * interval * 1000));
  });

  test("the zero payout action logs only the reschedule", () => {
    row(0.333, 1);
    const blockTime = new Date(start.getTime() + 1 * interval * 1000 + 1);
    const p = params(SECURITY, blockTime);
    const [action] = fixture.opsHelper.processVirtualOp("sm_sps", "alice", { action: "token_unstaking", params: p }, { block_num: SECURITY, block_time: blockTime });
    expect(action.success).toBe(true);
    expect(action.result).toHaveLength(1);
    expect(action.result![0].object_type).toBe("token_unstaking");
  });
});

describe("pg_numeric", () => {
  test("rounds half up and checks precision", () => {
    expect(roundPgNumeric("1.2345675", 12, 6)?.toString()).toBe("1.234568");
    expect(roundPgNumeric(1e6, 12, 6)).toBeUndefined();
    expect(roundPgNumeric(999999.9999994, 12, 6)?.toString()).toBe("999999.999999");
    expect(roundPriceForNumeric12_6(0.0000004)).toBeUndefined();
    expect(roundPriceForNumeric12_6("abc")).toBeUndefined();
  });
});


