/**
 * Firestore Security Rules Test Suite ("Dirty Dozen" Verification)
 * Run with @firebase/rules-unit-testing when Firebase Emulator Suite is active.
 */
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, collection, getDocs, query, where, limit, serverTimestamp } from 'firebase/firestore';
import fs from 'node:fs';

let testEnv: RulesTestEnvironment;
const BOARD_ID = 'tablero_st';

const validCardPayload = (uid: string, overrides: Record<string, any> = {}) => ({
  id: 'card_1700000000_200408752',
  boardId: BOARD_ID,
  ownerId: uid,
  type: 'OV',
  orderNumber: '200408752',
  client: 'CLIENTE DE PRUEBA S.A.',
  assignedPickerIds: ['picker_miguel'],
  labels: ['ov_tag'],
  items: [],
  clientCreatedAt: '2026-12-16T10:00:00.000Z',
  clientUpdatedAt: '2026-12-16T10:00:00.000Z',
  isMulti: false,
  status: 'picking',
  orderIndex: 0,
  createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(),
  ...overrides,
});

export async function runDirtyDozenRulesTests() {
  testEnv = await initializeTestEnvironment({
    projectId: 'gen-lang-client-0988375918',
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
  });

  const adminCtx = testEnv.authenticatedContext('admin_uid', {
    email: 'erling_bonilla@yahoo.com.mx',
    email_verified: true,
  });
  const memberCtx = testEnv.authenticatedContext('member_uid', {
    email: 'asignador@empresa.com',
    email_verified: true,
  });
  const outsiderCtx = testEnv.authenticatedContext('outsider_uid', {
    email: 'externo@otro.com',
    email_verified: true,
  });
  const spoofedAdminCtx = testEnv.authenticatedContext('spoof_uid', {
    email: 'erling_bonilla@yahoo.com.mx',
    email_verified: false,
  });
  const anonCtx = testEnv.unauthenticatedContext();

  // Seed parent board & member via rules-disabled admin block
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'boards', BOARD_ID), {
      name: 'Tablero Logístico ST',
      ownerId: 'admin_uid',
      clearEpoch: 1,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'boards', BOARD_ID, 'members', 'member_uid'), {
      uid: 'member_uid',
      boardId: BOARD_ID,
      role: 'asignador',
      displayName: 'Asignador',
      active: true,
      addedBy: 'admin_uid',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'boards', BOARD_ID, 'cards', 'card_done'), validCardPayload('admin_uid', {
      id: 'card_done',
      status: 'completed',
    }));
  });

  // 1. Unauthenticated read/write fails
  await assertFails(getDoc(doc(anonCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_done')));
  await assertFails(setDoc(doc(anonCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_1'), validCardPayload('anon')));

  // 2. Unverified admin email spoof fails
  await assertFails(setDoc(doc(spoofedAdminCtx.firestore(), 'boards', 'tablero_spoof'), {
    name: 'Spoof',
    ownerId: 'spoof_uid',
    clearEpoch: 1,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }));

  // 3. Shadow / ghost field injection fails
  await assertFails(setDoc(
    doc(memberCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_shadow'),
    validCardPayload('member_uid', { isAdminOverride: true })
  ));

  // 4. Identity spoofing on create fails
  await assertFails(setDoc(
    doc(memberCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_spoof'),
    validCardPayload('admin_uid')
  ));

  // 5. Orphaned card inside non-existent board fails
  await assertFails(setDoc(
    doc(memberCtx.firestore(), 'boards', 'ghost_board', 'cards', 'card_1'),
    validCardPayload('member_uid', { boardId: 'ghost_board' })
  ));

  // 6. Client timestamp forgery fails
  await assertFails(setDoc(doc(memberCtx.firestore(), 'boards', BOARD_ID, 'unassigned_trs', 'trq_1'), {
    id: 'trq_1',
    boardId: BOARD_ID,
    ownerId: 'member_uid',
    orderNumber: '200064505',
    note: 'FB TUBERIA',
    labels: ['traslado'],
    createdBy: 'Asignador',
    clientCreatedAt: '2026-12-16T10:00:00.000Z',
    clientUpdatedAt: '2026-12-16T10:00:00.000Z',
    createdAt: '2020-01-01T00:00:00Z',
    updatedAt: serverTimestamp(),
  }));

  // 7. ID poisoning / invalid ID characters fail
  await assertFails(setDoc(
    doc(memberCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card$bad'),
    validCardPayload('member_uid', { id: 'card$bad' })
  ));

  // 8. Terminal state locking: member cannot reopen completed card, admin can
  await assertFails(updateDoc(doc(memberCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_done'), {
    status: 'picking',
    updatedAt: serverTimestamp(),
  }));
  await assertSucceeds(updateDoc(doc(adminCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_done'), {
    status: 'picking',
    updatedAt: serverTimestamp(),
  }));

  // 9. Member privilege escalation fails
  await assertFails(updateDoc(doc(memberCtx.firestore(), 'boards', BOARD_ID, 'members', 'member_uid'), {
    role: 'master',
    updatedAt: serverTimestamp(),
  }));

  // 10. PII / Secret isolation: non-admin cannot read admin_secrets
  await assertFails(getDoc(doc(memberCtx.firestore(), 'boards', BOARD_ID, 'admin_secrets', 'user_pins')));

  // 11. Oversized array / string fails
  await assertFails(setDoc(
    doc(memberCtx.firestore(), 'boards', BOARD_ID, 'cards', 'card_big'),
    validCardPayload('member_uid', { labels: Array.from({ length: 20 }, (_, i) => `lbl_${i}`) })
  ));

  // 12. Outsider cannot list cards; verified member with matching boardId query succeeds
  await assertFails(getDocs(query(collection(outsiderCtx.firestore(), 'boards', BOARD_ID, 'cards'), where('boardId', '==', BOARD_ID), limit(50))));
  await assertSucceeds(getDocs(query(collection(memberCtx.firestore(), 'boards', BOARD_ID, 'cards'), where('boardId', '==', BOARD_ID), limit(50))));

  await testEnv.cleanup();
}
