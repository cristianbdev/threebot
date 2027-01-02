# The app has no reflection of its own, and the libraries bring their rules. Tink (the push library's
# decryption) only mentions these compile-time annotations.
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
