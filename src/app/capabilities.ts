import { createContext, useContext } from "react";

import type { CapabilityKey, ServerInfo } from "../api/types";

export const MIN_API_VERSION = {
  usbip: 2,
  openVpnAndOpenConnect: 3,
  taildrop: 4,
  ebpf: 6,
} as const;

export type Capability = CapabilityKey;

export interface ServerCapabilities {
  ready: boolean;
  supports(capability: Capability): boolean;
}

export function makeCapabilities(info: ServerInfo | number | null): ServerCapabilities {
  if (info === null) {
    return {
      ready: false,
      supports: () => false,
    };
  }
  if (typeof info === "number") {
    return {
      ready: true,
      supports: (capability) => {
        if (capability in MIN_API_VERSION) {
          return info >= MIN_API_VERSION[capability as keyof typeof MIN_API_VERSION];
        }
        return capability === "clashMode" || capability === "tailscale" || capability === "tailscaleSSH" || capability === "networkQuality" || capability === "stun";
      },
    };
  }
  const overrides = info.capabilities ?? {};
  return {
    ready: true,
    supports: (capability) => {
      if (capability in overrides) {
        return overrides[capability] === true;
      }
      if (capability in MIN_API_VERSION) {
        return info.apiVersion >= MIN_API_VERSION[capability as keyof typeof MIN_API_VERSION];
      }
      if (info.capabilities === undefined) {
        return (
          capability === "clashMode" ||
          capability === "tailscale" ||
          capability === "tailscaleSSH" ||
          capability === "networkQuality" ||
          capability === "stun"
        );
      }
      return false;
    },
  };
}

export const CapabilitiesContext = createContext<ServerCapabilities>(makeCapabilities(null));

export function useSupportsCapability(capability: Capability): boolean {
  return useContext(CapabilitiesContext).supports(capability);
}
