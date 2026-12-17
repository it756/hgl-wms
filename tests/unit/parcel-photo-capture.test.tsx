import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import ParcelPhotoCapture from "../../components/ParcelPhotoCapture";

describe("ParcelPhotoCapture", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
  });

  it("explains a denied camera permission and never offers a file picker", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    const onChange = vi.fn();

    const { container } = render(React.createElement(ParcelPhotoCapture, { photos: [], onChange }));
    fireEvent.click(screen.getByRole("button", { name: /open camera/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/camera permission was denied/i);
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
