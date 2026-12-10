// SPDX-License-Identifier: Apache-2.0
//
// A fake cluster of several ring members in this process: each is a real TLS listener with the real login,
// and every one of them answers a topology request from one shared view the test changes. A member's frames
// that are not topology go to the test. A real cluster is unit 14's.

import { decodeRingTopologyRequest } from '../../src/ring/topology.js';
import { OPCODE } from '../../src/ring/constants.js';
import type { Frame } from '../../src/wire/frame.js';
import { type FakeConnection, type FakeServer } from './fake-server.js';
import { blobOf, databaseRow, int32Of, int64Of, memberRow, replyDocument, rotation, tableOf } from './ring-topology.js';
import { RING_REPLY, startRingServer, type Ring, type RingServerOptions } from './ring-server.js';
import type { TlsIdentity } from './tls-identity.js';

export interface ClusterMember {
  id: string;
  ring: Ring;
  /** host:port, the member's client address. */
  address: string;
  /** The (epoch, state_seq) pair of every topology request this member received, in order. */
  asked: { epoch: bigint; stateSeq: bigint }[];
  /** Every other ring frame this member received. */
  frames: Frame[];
}

export interface ClusterOptions {
  /** Called for every ring frame that is not a topology request, with the member that got it. */
  onRing?: (member: ClusterMember, frame: Frame, on: FakeConnection) => void;
  /** Per member, called before its login runs. */
  onLogin?: (member: ClusterMember, frame: Frame, on: FakeConnection, number: number) => boolean;
  extra?: RingServerOptions['extra'];
  /** Called for every topology request before the cluster answers it; returning true means the test answered. */
  onTopology?: (member: ClusterMember, frame: Frame, on: FakeConnection) => boolean;
  /** The TLS identity of a member that is not served with the first one. */
  identities?: Record<string, TlsIdentity>;
}

/** The view every member answers topology requests with. */
export interface ClusterView {
  epoch: number;
  stateSeq: number;
  /** The ids listed as members, in the order the table ranks them. */
  listed: string[];
  /** The replication factor of database `app`. */
  rf: number;
}

export interface Cluster {
  members: ClusterMember[];
  view: ClusterView;
  /** The topology reply payload for the current view. */
  reply(): Uint8Array;
  byId(id: string): ClusterMember;
  /** Topology requests received by every member, in total. */
  askedTotal(): number;
}

export async function startCluster(identity: TlsIdentity, servers: FakeServer[], ids: string[], options: ClusterOptions = {}): Promise<Cluster> {
  const members: ClusterMember[] = [];
  const cluster: Cluster = {
    members,
    view: { epoch: 4, stateSeq: 9, listed: [...ids], rf: 2 },
    reply: () => replyFor(cluster),
    byId: (id) => {
      const found = members.find((member) => member.id === id);
      if (found === undefined) throw new Error(`no member ${id}`);
      return found;
    },
    askedTotal: () => members.reduce((sum, member) => sum + member.asked.length, 0),
  };
  for (const id of ids) {
    const slot: { member?: ClusterMember } = {};
    const ring = await startRingServer(options.identities?.[id] ?? identity, {
      ...(options.extra === undefined ? {} : { extra: options.extra }),
      onLogin: (frame, on, number) => (slot.member === undefined ? false : options.onLogin?.(slot.member, frame, on, number) === true),
      onRing: (frame, on) => {
        const member = slot.member as ClusterMember;
        if (frame.opcode === OPCODE.OpRingTopology) {
          const held = decodeRingTopologyRequest(frame.payload);
          member.asked.push(held);
          if (options.onTopology?.(member, frame, on) === true) return;
          const same = held.epoch !== 0n && held.epoch === BigInt(cluster.view.epoch) && held.stateSeq === BigInt(cluster.view.stateSeq);
          on.reply(RING_REPLY, frame.requestId, same
            ? replyDocument({ epoch: int64Of(cluster.view.epoch), state_seq: int64Of(cluster.view.stateSeq), unchanged: true })
            : cluster.reply());
          return;
        }
        member.frames.push(frame);
        options.onRing?.(member, frame, on);
      },
    }, servers);
    const member: ClusterMember = { id, ring, address: `127.0.0.1:${ring.server.port}`, asked: [], frames: [] };
    slot.member = member;
    members.push(member);
  }
  return cluster;
}

function replyFor(cluster: Cluster): Uint8Array {
  const listed = cluster.view.listed.slice().sort();
  return replyDocument({
    epoch: int64Of(cluster.view.epoch),
    state_seq: int64Of(cluster.view.stateSeq),
    voters: int32Of(listed.length),
    members: blobOf(...listed.map((id) => memberRow(2, 1, id, `192.0.2.1:${4433}`, cluster.byId(id).address))),
    table: tableOf(rotation(listed.length)),
    databases: [databaseRow('app', 1, cluster.view.rf)],
  });
}
