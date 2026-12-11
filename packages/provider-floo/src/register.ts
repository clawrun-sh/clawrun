import { registerProviderFactory } from "@clawrun/provider";
import { FlooSandboxProvider } from "./floo.js";

registerProviderFactory("floo", () => new FlooSandboxProvider());
