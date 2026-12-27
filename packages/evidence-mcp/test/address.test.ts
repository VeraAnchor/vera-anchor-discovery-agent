// Address policy of the Explorer transport (05 row 7): every refused range at both edges, with a public neighbour.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicIPv4, isPublicIPv6 } from "../src/address.ts";

test("IPv4: each special range is refused at its first and last address, and its public neighbours are not", () => {
  // [first, last, the address before, the address after]; null where the neighbour is itself refused.
  const ranges: [string, string, string | null, string | null][] = [
    ["0.0.0.0", "0.255.255.255", null, "1.0.0.0"], ["10.0.0.0", "10.255.255.255", "9.255.255.255", "11.0.0.0"],
    ["100.64.0.0", "100.127.255.255", "100.63.255.255", "100.128.0.0"], ["127.0.0.0", "127.255.255.255", "126.255.255.255", "128.0.0.0"],
    ["169.254.0.0", "169.254.255.255", "169.253.255.255", "169.255.0.0"], ["172.16.0.0", "172.31.255.255", "172.15.255.255", "172.32.0.0"],
    ["192.0.0.0", "192.0.0.255", "191.255.255.255", "192.0.1.0"], ["192.0.2.0", "192.0.2.255", "192.0.1.255", "192.0.3.0"],
    ["192.31.196.0", "192.31.196.255", "192.31.195.255", "192.31.197.0"], ["192.52.193.0", "192.52.193.255", "192.52.192.255", "192.52.194.0"],
    ["192.88.99.0", "192.88.99.255", "192.88.98.255", "192.88.100.0"], ["192.168.0.0", "192.168.255.255", "192.167.255.255", "192.169.0.0"],
    ["192.175.48.0", "192.175.48.255", "192.175.47.255", "192.175.49.0"], ["198.18.0.0", "198.19.255.255", "198.17.255.255", "198.20.0.0"],
    ["198.51.100.0", "198.51.100.255", "198.51.99.255", "198.51.101.0"], ["203.0.113.0", "203.0.113.255", "203.0.112.255", "203.0.114.0"],
    ["224.0.0.0", "255.255.255.255", "223.255.255.255", null],
  ];
  for (const [first, last, before, after] of ranges) {
    for (const refused of [first, last]) assert.equal(isPublicIPv4(refused), false, refused);
    for (const allowed of [before, after]) if (allowed !== null) assert.equal(isPublicIPv4(allowed), true, allowed);
  }
  assert.equal(isPublicIPv4("169.254.169.254"), false);
});

test("IPv6: only global unicast outside its special parts", () => {
  for (const a of [
    "::", "::1", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "100::1", "fc00::1", "fd12:3456::1", "fe80::1", "fec0::1", "ff02::1",
    "1fff:ffff::1", "4000::1", "5f00::1", "2001::1", "2001:10::1", "2001:20::1", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db8::1",
    "2001:0DB8:ffff::1", "2002:7f00:1::1", "2620:4f:8000::1", "3fff::1", "3fff:fff::1",
  ]) assert.equal(isPublicIPv6(a), false, a);
  for (const a of [
    "2001:200::1", "2001:db7::1", "2001:db9::1", "2003::1", "2606:4700::6810:84e5", "2620:4f:7fff::1", "2620:4f:8001::1", "2000::", "3ffe::1",
    "3fff:1000::1", "2A00:1450:4001:0800:0000:0000:0000:200e",
  ]) assert.equal(isPublicIPv6(a), true, a);
});

test("text that is not exactly one address in its plain form is never public", () => {
  for (const a of [
    "", " 8.8.8.8", "8.8.8.8 ", "8.8.8", "8.8.8.8.8", "08.8.8.8", "8.8.8.256", "0x8.8.8.8", "134744072", "8.8.8.8:443", "8.8.8.-8", "8.8.8.8\n",
    "2606:4700::6810:84e5", null, undefined, 8, ["8.8.8.8"], { toString: () => "8.8.8.8" },
  ]) assert.equal(isPublicIPv4(a), false, String(a));
  for (const a of [
    "", "2606:4700::6810::1", "2606:4700:1:2:3:4:5", "2606:4700:1:2:3:4:5:6:7", "2606:4700:1:2:3:4:5:6::", "2606:47000::1", "2606:4700::1%eth0",
    "[2606:4700::1]", "2606:4700::8.8.8.8", ":2606:4700:1:2:3:4:5:6", "2606:4700::1\n", "8.8.8.8", null, undefined, 1, ["2606:4700::1"],
  ]) assert.equal(isPublicIPv6(a), false, String(a));
});
