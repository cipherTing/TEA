package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.MatchMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class AccessibilityActionsTest {

    private fun expectInvalidSelector(block: () -> Unit): HelperCommandException {
        try {
            block()
            fail("Expected HelperCommandException(INVALID_SELECTOR)")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.INVALID_SELECTOR, ex.code)
            return ex
        }
        throw AssertionError("unreachable")
    }

    @Test
    fun `validate accepts valid selectors and rejects empty, anchor-only, or negative index`() {
        AccessibilityActions.validate(ElementSelector(text = "Save"))
        AccessibilityActions.validate(ElementSelector(id = "com.app:id/ok", index = 0))
        AccessibilityActions.validate(ElementSelector(label = "Close", index = 2))
        AccessibilityActions.validate(ElementSelector(elementType = "Button", anchorText = "Profile"))

        val emptyEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector())
        }
        assertFalse(emptyEx.message.orEmpty().contains("anchor_text"))

        expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(text = "   ", label = "\t"))
        }

        val anchorOnlyEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(anchorText = "Wi-Fi"))
        }
        assertTrue(anchorOnlyEx.message.orEmpty().contains("anchor_text only scopes matching"))

        val negativeIndexEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(text = "Save", index = -1))
        }
        assertTrue(negativeIndexEx.message.orEmpty().contains("zero or greater"))
    }

    @Test
    fun `FieldMatcher handles blank, exact, contains, regex, and invalid regex`() {
        // Blank or null query acts as a wildcard (matches even null actual).
        val blankMatcher = FieldMatcher("   ", MatchMode.EXACT, "text")
        assertTrue(blankMatcher.matches(null))
        assertTrue(blankMatcher.matches("anything"))

        // Exact: trims both sides, case-insensitive, rejects partial matches.
        val exact = FieldMatcher("  Save  ", MatchMode.EXACT, "text")
        assertTrue(exact.matches("save"))
        assertTrue(exact.matches("  SAVE\n"))
        assertFalse(exact.matches("Save Draft"))
        assertFalse(exact.matches(null))

        // Contains: trims query, case-insensitive substring match.
        val contains = FieldMatcher("Draft", MatchMode.CONTAINS, "text")
        assertTrue(contains.matches("Save draft now"))
        assertTrue(contains.matches("DRAFT"))
        assertFalse(contains.matches("Publish"))
        assertFalse(contains.matches(null))

        // Regex: case-insensitive + DOT_MATCHES_ALL crosses line breaks.
        val regex = FieldMatcher("apply.*now", MatchMode.REGEX, "label")
        assertTrue(regex.matches("APPLY\nNOW"))
        assertTrue(regex.matches("Prefix apply later\nnow suffix"))
        assertFalse(regex.matches("Cancel"))
        assertFalse(regex.matches(null))

        // Invalid regex throws INVALID_SELECTOR naming the field.
        val invalidEx = expectInvalidSelector {
            FieldMatcher("[unclosed", MatchMode.REGEX, "label")
        }
        assertTrue(invalidEx.message.orEmpty().contains("label=\"[unclosed\""))
        assertTrue(invalidEx.message.orEmpty().contains("not a valid regular expression"))
    }

    @Test
    fun `FieldMatcher matchesClassName matches both full and short Android widget class names`() {
        // Exact short class name matches the last segment without matching superstrings.
        val exactShort = FieldMatcher("Button", MatchMode.EXACT, "element_type")
        assertTrue(exactShort.matchesClassName("android.widget.Button"))
        assertTrue(exactShort.matchesClassName("com.example.ui.button"))
        assertTrue(exactShort.matchesClassName("Button"))
        assertFalse(exactShort.matchesClassName("android.widget.ImageButton"))
        assertFalse(exactShort.matchesClassName("android.widget."))
        assertFalse(exactShort.matchesClassName(null))

        // Exact fully-qualified class name requires exact package + class match.
        val exactFull = FieldMatcher("android.widget.Button", MatchMode.EXACT, "element_type")
        assertTrue(exactFull.matchesClassName("android.widget.Button"))
        assertFalse(exactFull.matchesClassName("com.example.ui.Button"))
        assertFalse(exactFull.matchesClassName("Button"))

        // Anchored regex matches short class name as well as full class name.
        val regexAnchoredShort = FieldMatcher("^FrameLayout$", MatchMode.REGEX, "element_type")
        assertTrue(regexAnchoredShort.matchesClassName("android.widget.FrameLayout"))
        assertFalse(regexAnchoredShort.matchesClassName("androidx.core.CustomFrameLayout"))

        val regexFullPkg = FieldMatcher("^android\\.widget\\.", MatchMode.REGEX, "element_type")
        assertTrue(regexFullPkg.matchesClassName("android.widget.FrameLayout"))
        assertFalse(regexFullPkg.matchesClassName("com.example.FrameLayout"))

        // Contains and blank wildcard remain consistent.
        val contains = FieldMatcher("Frame", MatchMode.CONTAINS, "element_type")
        assertTrue(contains.matchesClassName("android.widget.FrameLayout"))
        assertFalse(contains.matchesClassName("android.widget.Button"))

        val wildcard = FieldMatcher(null, MatchMode.EXACT, "element_type")
        assertTrue(wildcard.matchesClassName(null))
        assertTrue(wildcard.matchesClassName("android.widget.Button"))
    }

    @Test
    fun `ElementSelector describe and describeWithoutAnchor format selector fields consistently`() {
        assertEquals("an empty selector", ElementSelector().describe())
        assertEquals("an empty selector", ElementSelector().describeWithoutAnchor())

        val full = ElementSelector(
            id = "btn_save",
            text = "Save",
            label = "Save document",
            elementType = "Button",
            anchorText = "Draft",
            matchMode = MatchMode.EXACT,
        )
        assertEquals(
            """id="btn_save" + text="Save" + label="Save document" + element_type="Button" + anchor_text="Draft" + mode=exact""",
            full.describe(),
        )
        assertEquals(
            """id="btn_save" + text="Save" + label="Save document" + element_type="Button" + mode=exact""",
            full.describeWithoutAnchor(),
        )

        val blankAnchor = ElementSelector(text = "OK", anchorText = "   ", matchMode = MatchMode.REGEX)
        assertEquals("""text="OK" + mode=regex""", blankAnchor.describe())
    }

    @Test
    fun `normalize, levenshtein, dice, and similarity compute fuzzy caption scores`() {
        assertEquals("helloworld", AccessibilityActions.normalize("  Hello \t World \n "))

        // Levenshtein edit distance.
        assertEquals(0, AccessibilityActions.levenshtein("save", "save"))
        assertEquals(4, AccessibilityActions.levenshtein("", "save"))
        assertEquals(3, AccessibilityActions.levenshtein("kitten", "sitting"))
        assertEquals(1, AccessibilityActions.levenshtein("账号安全", "账号安防"))
        assertEquals(2, AccessibilityActions.levenshtein("账号安全", "账户安装"))

        // Sorensen-Dice over character bigrams.
        assertEquals(1.0, AccessibilityActions.dice("a", "a"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("a", "b"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("a", "ab"), 1e-9)
        assertEquals(1.0, AccessibilityActions.dice("night", "night"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("abc", "xyz"), 1e-9)
        // "night" -> {ni, ig, gh, ht}, "nacht" -> {na, ac, ch, ht} => 1 shared / 4 avg = 0.25.
        assertEquals(0.25, AccessibilityActions.dice("night", "nacht"), 1e-9)
        // Duplicate bigrams respect multiset counts: "aaaa" (3x "aa") vs "aa" (1x "aa") => 2*1/(3+1)=0.5.
        assertEquals(0.5, AccessibilityActions.dice("aaaa", "aa"), 1e-9)

        // Combined similarity: max(normalized edit similarity, bigram Dice).
        assertEquals(1.0, AccessibilityActions.similarity("", ""), 1e-9)
        assertEquals(1.0, AccessibilityActions.similarity("settings", "settings"), 1e-9)
        assertEquals(0.0, AccessibilityActions.similarity("abc", "xyz"), 1e-9)

        // Long string differing by an appended word stays high via shared bigrams.
        val a = AccessibilityActions.normalize("Continue with Google Account")
        val b = AccessibilityActions.normalize("Continue with Google")
        val score = AccessibilityActions.similarity(a, b)
        assertTrue("Expected high similarity for shared prefix caption, got $score", score >= 0.75)

        // Short typo stays above the 0.45 suggestion threshold.
        val typo = AccessibilityActions.similarity(
            AccessibilityActions.normalize("Action Itm 1"),
            AccessibilityActions.normalize("Action Item 1"),
        )
        assertTrue("Expected typo similarity >= 0.45, got $typo", typo >= 0.45)
    }
}
