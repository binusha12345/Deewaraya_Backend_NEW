const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getAccountAccessError,
  isVerifiedOwner,
  isAutoActivatableOwner,
} = require("../utils/accountAccess");
const { verifiedOwnerOnly } = require("../middleware/authMiddleware");

test("only active, verified owners pass owner authorization", () => {
  assert.equal(isVerifiedOwner({
    role: "owner",
    verified: true,
    accountStatus: "active",
    status: "active",
  }), true);
  assert.equal(isVerifiedOwner({
    role: "owner",
    verified: false,
    verificationStatus: "pending",
    accountStatus: "active",
  }), false);
  assert.equal(isVerifiedOwner({
    role: "owner",
    verified: true,
    accountStatus: "deactivated",
  }), false);
  assert.equal(isVerifiedOwner({ role: "driver", verified: true }), false);
});

test("pending owners, pending drivers, and invited drivers cannot sign in", () => {
  assert.match(
    getAccountAccessError({ role: "owner_applicant", accountStatus: "approval_pending" }),
    /awaiting activation/
  );
  assert.match(
    getAccountAccessError({ role: "driver", accountStatus: "approval_pending" }),
    /Boat Owner approval/
  );
  assert.match(
    getAccountAccessError({ role: "driver", accountStatus: "invited" }),
    /invitation/
  );
  assert.equal(
    getAccountAccessError({ role: "driver", accountStatus: "active" }),
    null
  );
});

test("owner applications can be activated on login but invitations and rejected owners cannot", () => {
  assert.equal(isAutoActivatableOwner({
    role: "owner_applicant",
    accountStatus: "approval_pending",
    verificationStatus: "pending",
    status: "pending",
  }), true);
  assert.equal(isAutoActivatableOwner({
    role: "owner",
    verified: false,
    accountStatus: "invited",
    status: "invited",
  }), false);
  assert.equal(isAutoActivatableOwner({
    role: "owner_applicant",
    accountStatus: "deactivated",
    verificationStatus: "rejected",
    status: "rejected",
  }), false);
  assert.equal(isAutoActivatableOwner({ role: "driver", accountStatus: "approval_pending" }), false);
});

test("verifiedOwnerOnly rejects drivers and permits an approved owner", () => {
  const invoke = (user) => {
    let statusCode;
    let nextCalled = false;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json() {
        return this;
      },
    };
    verifiedOwnerOnly({ user }, res, () => { nextCalled = true; });
    return { statusCode, nextCalled };
  };

  assert.deepEqual(invoke({ role: "driver", accountStatus: "active" }), {
    statusCode: 403,
    nextCalled: false,
  });
  assert.deepEqual(invoke({
    role: "owner",
    verified: true,
    accountStatus: "active",
    status: "active",
  }), {
    statusCode: undefined,
    nextCalled: true,
  });
});
