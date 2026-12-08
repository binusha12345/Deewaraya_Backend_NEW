const isVerifiedOwner = (user) =>
  user?.role === "owner" &&
  (user.verified === true || user.verificationStatus === "verified") &&
  (!user.accountStatus || user.accountStatus === "active") &&
  (!user.status || user.status === "active");

const isAutoActivatableOwner = (user) => {
  const isPendingOwner =
    user?.role === "owner_applicant" ||
    (user?.role === "owner" &&
      (user.verified !== true ||
        user.verificationStatus === "pending" ||
        user.accountStatus === "approval_pending" ||
        user.status === "pending"));
  const isInactive =
    user?.accountStatus === "invited" ||
    user?.accountStatus === "deactivated" ||
    ["banned", "deactivated", "rejected"].includes(user?.status) ||
    user?.verificationStatus === "rejected";
  return isPendingOwner && !isInactive;
};

const getAccountAccessError = (user) => {
  if (
    user?.accountStatus === "deactivated" ||
    user?.status === "banned" ||
    user?.status === "deactivated" ||
    user?.status === "rejected" ||
    user?.verificationStatus === "rejected"
  ) {
    return "This account is not active. Contact an administrator or your Boat Owner.";
  }
  if (user?.role === "owner_applicant") {
    return "Your Boat Owner account is awaiting activation.";
  }
  if (user?.role === "driver" && user?.accountStatus === "approval_pending") {
    return "Your Boat Driver account is awaiting Boat Owner approval.";
  }
  if (user?.accountStatus === "approval_pending") {
    return "This account is awaiting approval.";
  }
  if (user?.accountStatus === "invited") {
    return "Activate your account using the invitation link before signing in.";
  }
  if (user?.role === "owner" && !isVerifiedOwner(user)) {
    return "Your Boat Owner account is not active. Please contact support.";
  }
  return null;
};

module.exports = { getAccountAccessError, isVerifiedOwner, isAutoActivatableOwner };
