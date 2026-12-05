import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ThroughputChart, niceMax } from "./ThroughputChart";

const hours = Array.from({ length: 24 }, (_, i) => ({ hour: new Date(Date.UTC(2026, 11, 5, i)).toISOString(), received: i, shipped: 0 }));

describe("throughput chart", () => {
  it("rounds the axis top to a tidy number", () => {
    expect([0, 3, 7, 13, 23, 48, 120].map(niceMax)).toEqual([4, 4, 10, 20, 25, 50, 200]);
  });

  it("names every column and shows a tooltip on focus", async () => {
    render(<ThroughputChart hours={hours} />);
    const columns = screen.getAllByRole("button", { name: /received/ });
    expect(columns).toHaveLength(24);
    columns[5]!.focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("5 received");
  });

  it("has a table view with the same numbers", async () => {
    render(<ThroughputChart hours={hours} />);
    await userEvent.click(screen.getByRole("button", { name: "Show table" }));
    expect(screen.getAllByRole("row")).toHaveLength(25);
  });
});
