package dev.relay.pocket

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp

/** The variables of client/src/styles.css. */
val Obsidian = Color(0xFF090B0F)
val Panel = Color(0xFF12151E)
val Raised = Color(0xFF1A1F2A)
val Line = Color(0x21FFFFFF)
val Ink = Color(0xFFE4E8EE)
val Dim = Color(0xFFA3ACB9)
val Cyan = Color(0xFF45D6E6)
val Emerald = Color(0xFF52D19B)
val Amber = Color(0xFFDCC27A)
val Coral = Color(0xFFFF8372)

private val colors = darkColorScheme(
    primary = Cyan, onPrimary = Obsidian, primaryContainer = Raised, onPrimaryContainer = Ink,
    secondary = Emerald, onSecondary = Obsidian, secondaryContainer = Raised, onSecondaryContainer = Ink,
    background = Obsidian, onBackground = Ink, surface = Obsidian, onSurface = Ink,
    surfaceVariant = Raised, onSurfaceVariant = Dim, surfaceTint = Color.Transparent,
    surfaceContainerLowest = Obsidian, surfaceContainerLow = Panel, surfaceContainer = Panel, surfaceContainerHigh = Panel, surfaceContainerHighest = Raised,
    outline = Color(0xFF56636F), outlineVariant = Line, error = Coral, onError = Obsidian,
)

@Composable
fun RelayTheme(content: @Composable () -> Unit) = MaterialTheme(
    colorScheme = colors,
    shapes = Shapes(extraSmall = RoundedCornerShape(6.dp), small = RoundedCornerShape(8.dp), medium = RoundedCornerShape(8.dp), large = RoundedCornerShape(10.dp), extraLarge = RoundedCornerShape(14.dp)),
    content = content,
)

@Composable
fun Glyph(@DrawableRes id: Int, label: String? = null, tint: Color = LocalContentColor.current) = Icon(painterResource(id), label, Modifier.size(22.dp), tint)
