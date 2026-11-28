// 818 Accounting Serve: site scripts

var CONTACT_EMAIL = "garog@818accountingserve.com";

// The Worker in worker/ (chat and client portal). Locally it runs on port 8787
// under the same hostname as the page; on the live site it is
// api.818accountingserve.com. Both keep the portal's cookie same-site. Any
// other host (such as vram123.github.io) gets "", which turns the portal off
// and makes the chat show its fallback, because the cookie would be cross-site.
var API_BASE = /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
  ? "http://" + location.hostname + ":8787"
  : /^(www\.)?818accountingserve\.com$/.test(location.hostname)
    ? "https://api.818accountingserve.com"
    : "";

// Footer year
var year = document.getElementById("year");
if (year) year.textContent = new Date().getFullYear();

// Contact form: the site is static (GitHub Pages), so open the visitor's
// email app with the message filled in.
var contactForm = document.getElementById("contact-form");
if (contactForm) {
  contactForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var name = contactForm.elements.name.value.trim();
    var email = contactForm.elements.email.value.trim();
    var message = contactForm.elements.message.value.trim();
    var subject = "Website inquiry from " + name;
    var body = message + "\n\nName: " + name + "\nEmail: " + email;
    window.location.href = "mailto:" + CONTACT_EMAIL +
      "?subject=" + encodeURIComponent(subject) +
      "&body=" + encodeURIComponent(body);
    document.getElementById("form-note").textContent =
      "Opening your email app. If nothing happens, email us at " + CONTACT_EMAIL + ".";
  });
}

// Newsletter signup
var newsletter = document.getElementById("newsletter-form");
if (newsletter) {
  newsletter.addEventListener("submit", function (e) {
    e.preventDefault();
    var email = newsletter.elements.email.value.trim();
    window.location.href = "mailto:" + CONTACT_EMAIL +
      "?subject=" + encodeURIComponent("Newsletter signup") +
      "&body=" + encodeURIComponent("Please add " + email + " to the newsletter.");
  });
}

// Back links: return to the previous page when the visitor came from this
// site; otherwise follow the link's href (home, or the dashboard for intake).
document.querySelectorAll(".back-link").forEach(function (link) {
  link.addEventListener("click", function (e) {
    var fromHere = false;
    try { fromHere = new URL(document.referrer).origin === location.origin; } catch (err) {}
    if (fromHere && history.length > 1) {
      e.preventDefault();
      history.back();
    }
  });
});
