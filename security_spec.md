# VOLEXMC Firestore Security Specification

## 1. Data Invariants
1. Orders can never be created with a pre-approved status (`Approved`, `Delivered`, `Under Review`, `Rejected`); client creation is strictly locked to `status == 'Pending'`, `userId == request.auth.uid`, no `adminNotes`/`deliveryStatus`, `refundStatus` absent or `'None'`, and must reference an existing product document in `/products/{productId}`.
2. Users can never self-assign admin roles (`role: 'admin'`) or reactivate a suspended account (`status: 'Suspended' -> 'Active'`) during registration or profile updates.
3. User profiles containing email addresses are isolated to the owner (`request.auth.uid == uid`) or verified admins; blanket `isSignedIn()` reads or `list` queries on `/users` are forbidden.
4. All timestamp fields (`createdAt`, `updatedAt`) are verified against `request.time`, and `createdAt`/`userId`/`id` are immutable after creation.
5. Support tickets are owned by `request.auth.uid`, created with `status == 'Open'` and no `adminReply`; only verified admins can post `adminReply` or change `status`.
6. Refund requests are owned by `request.auth.uid`, created strictly with `status == 'Requested'`, no `adminNote`, and must reference an order owned by the requester. Only verified admins can approve/reject refunds.
7. Public catalog & CMS collections (`products`, `categories`, `paymentMethods`, `siteConfig`, `storeSettings`, `staff`, `wikiArticles`, `rules`, `announcements`, `serverEvents`) are publicly readable and writable strictly by verified admins (`isAdmin()`).
8. Website editor draft configs (`/websiteConfig/draft` and version docs) and promo codes (`/coupons`) and admin audit logs (`/activityLogs`) are strictly admin-only; only `/websiteConfig/published` is publicly readable.
9. Player subcollections (`/users/{uid}/wishlist`, `/users/{uid}/notifications`) are strictly isolated to the owning user or verified admins.

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. **Self-Approved Order**: Create `/orders/ord_1` with `status: 'Approved'`.
2. **Order Identity Spoofing**: Create `/orders/ord_2` with `userId: 'victim_uid'` while signed in as `attacker_uid`.
3. **Ghost Field Shadow Write on Order**: Create `/orders/ord_3` with extra unexpected key `isPaid: true`.
4. **Non-Existent Product Reference**: Create `/orders/ord_4` referencing `productId: 'nonexistent_prod'`.
5. **User Updating Own Order Status**: Update `/orders/ord_1` as owner changing `status` to `'Delivered'`.
6. **Privilege Escalation on Profile Create**: Create `/users/attacker_uid` with `role: 'admin'`.
7. **Privilege Escalation on Profile Update**: Update `/users/attacker_uid` changing `role` from `'user'` to `'admin'` or changing `status` from `'Suspended'` to `'Active'`.
8. **PII Leak via Blanket User List**: Signed-in non-admin user runs `list` on `/users`.
9. **Draft Website Config Leak**: Non-admin user reads `/websiteConfig/draft` or lists `/coupons`.
10. **Unverified Email Spoofing**: Request where `request.auth.token.email == 'shisirtharu16@gmail.com'` but `email_verified == false` attempting a product write.
11. **Refund Hijacking**: User creates `/refundRequests/ref_1` referencing an `orderId` owned by another user.
12. **Support Ticket Reply Injection**: Ticket owner updates `/supportTickets/t_1` modifying `adminReply` or `status: 'Resolved'`.
