import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRememberedHostFilePanes,
  isValidEntryName,
  readRememberedHostFilePanes,
  saveRememberedHostFilePanes,
  suggestCopyName,
} from "./host-file-state";

describe("host-file-state", () => {
  beforeEach(() => {
    clearRememberedHostFilePanes();
  });

  it("suggests copy names for files, dotfiles, multi-dot names, and directories", () => {
    expect(suggestCopyName("segatools.ini", false)).toBe("segatools_copy.ini");
    expect(suggestCopyName("archive.tar.gz", false)).toBe("archive.tar_copy.gz");
    expect(suggestCopyName("README", false)).toBe("README_copy");
    expect(suggestCopyName(".env", false)).toBe(".env_copy");
    expect(suggestCopyName("A001.opt", true)).toBe("A001.opt_copy");
    expect(suggestCopyName("  folder  ", true)).toBe("folder_copy");
    expect(suggestCopyName("   ", false)).toBe("");
  });

  it("validates single path segment names", () => {
    expect(isValidEntryName("segatools.ini")).toBe(true);
    expect(isValidEntryName("新建文件夹")).toBe(true);
    expect(isValidEntryName("")).toBe(false);
    expect(isValidEntryName("   ")).toBe(false);
    expect(isValidEntryName(".")).toBe(false);
    expect(isValidEntryName("..")).toBe(false);
    expect(isValidEntryName("sub/file.txt")).toBe(false);
    expect(isValidEntryName("sub\\file.txt")).toBe(false);
    expect(isValidEntryName("bad\0name")).toBe(false);
  });

  it("remembers and restores pane paths per deviceId", () => {
    expect(readRememberedHostFilePanes("dev-1")).toBeNull();
    saveRememberedHostFilePanes("dev-1", {
      leftPath: "D:\\Games\\maimai",
      rightPath: "D:\\Games\\maimai\\option",
      activePane: "right",
    });
    expect(readRememberedHostFilePanes("dev-1")).toEqual({
      leftPath: "D:\\Games\\maimai",
      rightPath: "D:\\Games\\maimai\\option",
      activePane: "right",
    });
    expect(readRememberedHostFilePanes("dev-2")).toBeNull();
  });
});
