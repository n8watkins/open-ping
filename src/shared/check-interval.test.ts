import { describe, expect, it } from "vitest";

import {
  checkedEveryText,
  everyLabel,
  intervalLabel,
  INTERVAL_REASONS,
  intervalReasonDetail,
  intervalReasonNote,
} from "./check-interval";

describe("check intervals", () => {
  it("labels intervals plainly", () => {
    expect(intervalLabel(1)).toBe("1 minute");
    expect(intervalLabel(12)).toBe("12 minutes");
    expect(intervalLabel(60)).toBe("1 hour");
    expect(intervalLabel(120)).toBe("2 hours");
    expect(intervalLabel(90)).toBe("90 minutes");
    expect(everyLabel(1)).toBe("every minute");
    expect(everyLabel(12)).toBe("every 12 minutes");
    expect(everyLabel(60)).toBe("every hour");
  });
});

describe("saying how often a monitor is really checked", () => {
  it("says it plainly when it runs as set", () => {
    expect(checkedEveryText(720, "set")).toBe("Checks every 12 minutes");
    expect(checkedEveryText(60, "set")).toBe("Checks every minute");
    expect(checkedEveryText(3600, "set")).toBe("Checks every hour");
    expect(intervalReasonDetail(720, 720, "set")).toBeNull();
  });

  it("names the reason in brackets when it runs at another speed", () => {
    expect(checkedEveryText(1440, "run_capacity")).toBe("Checked every 24 minutes (more monitors than one run can check)");
    expect(checkedEveryText(720, "install_schedule")).toBe("Checked every 12 minutes (this install's schedule)");
    for (const reason of INTERVAL_REASONS) expect(intervalReasonNote(reason) === null).toBe(reason === "set");
  });

  it("explains the difference in a sentence that names the setting", () => {
    expect(intervalReasonDetail(3600, 720, "install_schedule")).toBe(
      "Set to every hour, but this install checks every monitor on its 12-minute schedule.",
    );
  });
});
